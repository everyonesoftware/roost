import { createSocket } from "node:dgram";
import type { Socket as UdpSocket } from "node:dgram";
import { createConnection, isIPv4 } from "node:net";
import type { Socket } from "node:net";
import { networkInterfaces } from "node:os";

export type KasaCandidate = { key: string; address: string; name: string; model: string; kind: "switch"; on: boolean };

export interface KasaAdapter {
  discover(address?: string): Promise<KasaCandidate[]>;
  read(address: string): Promise<KasaCandidate>;
  power(address: string, key: string, on: boolean): Promise<KasaCandidate>;
}

const port = 9999;
const maxPayload = 16 * 1024;
const tcpDeadlineMs = 1500;
const udpDeadlineMs = 900;
const maxDiscoveryPackets = 256;
const maxDiscoveryDevices = 64;
const maxConcurrentTcp = 32;
const sysinfo = { system: { get_sysinfo: {} } };
const utf8 = new TextDecoder("utf-8", { fatal: true });

type ConnectTcp = (address: string, port: number) => Socket;

function ipv4Number(address: string): number {
  return address.split(".").reduce((value, octet) => (value << 8) | Number(octet), 0);
}

export function isKasaAddress(value: unknown): value is string {
  if (typeof value !== "string" || !isIPv4(value)) return false;
  const [a, b, , d] = value.split(".").map(Number);
  if (!(a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))) return false;
  // Be conservative where the destination subnet mask is not known.
  if (d === 0 || d === 255) return false;
  const target = ipv4Number(value);
  for (const interfaces of Object.values(networkInterfaces())) {
    for (const iface of interfaces ?? []) {
      if (iface.family !== "IPv4") continue;
      const mask = ipv4Number(iface.netmask);
      if (mask === 0 || mask === -1 || mask === -2) continue; // Ignore /0, /32, and /31.
      const network = ipv4Number(iface.address) & mask;
      if (target === network || target === (network | ~mask)) return false;
    }
  }
  return true;
}

// Legacy Kasa uses chained XOR with seed 0xAB, not encryption or authentication.
function encode(body: object): Buffer {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  let previous = 0xab;
  for (let i = 0; i < payload.length; i++) {
    previous ^= payload[i];
    payload[i] = previous;
  }
  return payload;
}

function decode(wire: Buffer): unknown {
  if (!wire.length || wire.length > maxPayload) throw new Error("Invalid Kasa payload length");
  const payload = Buffer.allocUnsafe(wire.length);
  let previous = 0xab;
  for (let i = 0; i < wire.length; i++) {
    payload[i] = wire[i] ^ previous;
    previous = wire[i];
  }
  try {
    const text = utf8.decode(payload);
    const parsed: unknown = JSON.parse(text);
    rejectDuplicateKeys(text);
    return parsed;
  } catch {
    throw new Error("Invalid Kasa JSON response");
  }
}

// JSON.parse accepts duplicate keys. Reject ambiguous identities, states, and acknowledgments.
function rejectDuplicateKeys(text: string): void {
  const containers: (Set<string> | null)[] = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"(?:\s*:)?|[{}\[\]]/gs)) {
    if (token === "{") containers.push(new Set());
    else if (token === "[") containers.push(null);
    else if (token === "}" || token === "]") containers.pop();
    else if (token.endsWith(":")) {
      const keys = containers.at(-1);
      const key: string = JSON.parse(token.slice(0, -1));
      if (keys?.has(key)) throw new Error("Duplicate JSON key");
      keys?.add(key);
    }
  }
}

function fields(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  throw new Error("Invalid Kasa response shape");
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);
}

function validKey(value: unknown): value is string {
  return boundedString(value, 128) && value.trim() === value;
}

function candidate(body: unknown, address: string): KasaCandidate {
  const data = fields(fields(fields(body).system).get_sysinfo);
  const types = [data.mic_type, data.type].filter((type) => type !== undefined);
  // No bulbs, strips (child relays), dimmers without a relay, or other device classes.
  if (data.err_code !== 0 || !types.length || types.some((type) => type !== "IOT.SMARTPLUGSWITCH") ||
      (data.child_num !== undefined && data.child_num !== 0) || data.children !== undefined) {
    throw new Error("Not a supported legacy Kasa switch");
  }
  const { deviceId: key, alias, model, relay_state: relay } = data;
  if (!validKey(key) || !boundedString(model, 96) || !model.trim() || (relay !== 0 && relay !== 1)) {
    throw new Error("Invalid Kasa switch information");
  }
  const name = boundedString(alias, 128) && alias.trim() ? alias.trim() : model.trim();
  return { key, address, name, model: model.trim(), kind: "switch", on: relay === 1 };
}

function tcpRequest(socket: Socket, command: object, connected: boolean): Promise<unknown> {
  if (socket.destroyed || socket.readableEnded || socket.writableEnded) return Promise.reject(new Error("Kasa TCP connection closed"));
  const requestBody = encode(command);
  const request = Buffer.allocUnsafe(requestBody.length + 4);
  request.writeUInt32BE(requestBody.length);
  requestBody.copy(request, 4);
  return new Promise<Buffer>((resolve, reject) => {

    const header = Buffer.allocUnsafe(4);
    let headerSize = 0;
    let body: Buffer | undefined;
    let bodySize = 0;
    let done = false;
    const timeout = setTimeout(() => finish(new Error("Kasa TCP request timed out")), tcpDeadlineMs);

    function finish(result: Buffer | Error): void {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      socket.off("error", onError).off("close", onClose).off("end", onClose).off("connect", onConnect).off("data", onData);
      if (result instanceof Error) { socket.destroy(); reject(result); }
      else resolve(result);
    }

    const onError = () => finish(new Error("Kasa TCP connection failed"));
    const onClose = () => finish(new Error("Kasa TCP connection closed with an incomplete response"));
    const onConnect = () => { socket.write(request); };
    function onData(chunk: Buffer) {
      if (done) return;
      let offset = 0;
      if (!body) {
        offset = Math.min(chunk.length, 4 - headerSize);
        headerSize += chunk.copy(header, headerSize, 0, offset);
        if (headerSize < 4) return;
        const length = header.readUInt32BE();
        if (!length || length > maxPayload) return finish(new Error("Invalid Kasa TCP frame length"));
        body = Buffer.allocUnsafe(length);
      }
      if (chunk.length - offset > body.length - bodySize) return finish(new Error("Unexpected data after Kasa TCP frame"));
      bodySize += chunk.copy(body, bodySize, offset);
      if (bodySize === body.length) finish(body);
    }
    socket.on("error", onError).once("close", onClose).once("end", onClose).on("data", onData);
    if (connected) onConnect(); else socket.once("connect", onConnect);
  }).then(decode);
}

async function withConnection<T>(connect: ConnectTcp, address: string, operation: (request: (command:object)=>Promise<unknown>)=>Promise<T>): Promise<T> {
  if (!isKasaAddress(address)) throw new Error("Kasa requires a private IPv4 unicast address");
  const socket = connect(address, port);
  let connected = false;
  socket.once("connect", () => { connected = true; });
  // This listener remains installed between exchanges, including after a late write error.
  socket.on("error", () => socket.destroy());
  try { return await operation(command => tcpRequest(socket, command, connected)); }
  finally { socket.destroy(); }
}

function broadcast(createUdpSocket: () => UdpSocket): Promise<KasaCandidate[]> {
  return new Promise((resolve, reject) => {
    const socket = createUdpSocket();
    const devices = new Map<string, KasaCandidate>();
    const keys = new Map<string, number>();
    const addresses = new Map<string, number>();
    let received = 0;
    let done = false;
    let sent = false;
    const timer = setTimeout(() => finish(sent ? undefined : new Error("Kasa UDP discovery timed out")), udpDeadlineMs);

    function finish(error?: Error): void {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* An unbound or closed socket has no handle to release. */ }
      if (error) reject(error);
      else resolve([...devices.values()].filter(({ key, address }) => keys.get(key) === 1 && addresses.get(address) === 1));
    }

    socket.on("error", () => finish(new Error("Kasa UDP discovery failed")));
    socket.once("close", () => finish(new Error("Kasa UDP discovery socket closed")));
    socket.on("message", (message, peer) => {
      if (done) return;
      if (++received > maxDiscoveryPackets) return finish(new Error("Kasa discovery datagram limit exceeded"));
      if (peer.family !== "IPv4" || !message.length || message.length > maxPayload || !isKasaAddress(peer.address)) return;
      let device: KasaCandidate;
      try { device = candidate(decode(message), peer.address); } catch { return; }
      const pair = `${device.address}:${device.key}`;
      if (devices.has(pair)) return;
      if (devices.size >= maxDiscoveryDevices) return finish(new Error("Kasa discovery device limit exceeded"));
      devices.set(pair, device);
      keys.set(device.key, (keys.get(device.key) ?? 0) + 1);
      addresses.set(device.address, (addresses.get(device.address) ?? 0) + 1);
    });
    socket.once("listening", () => {
      if (done) return;
      try {
        socket.setBroadcast(true);
        // The only non-unicast destination: one fixed IPv4 local broadcast carrying a read probe.
        socket.send(encode(sysinfo), port, "255.255.255.255", (error) => {
          if (error) finish(new Error("Kasa UDP discovery send failed"));
          else sent = true;
        });
      } catch {
        finish(new Error("Kasa UDP discovery send failed"));
      }
    });
    try { socket.bind(0, "0.0.0.0"); } catch { finish(new Error("Kasa UDP discovery bind failed")); }
  });
}

// Socket factories are exercised by disposable fixtures; callers cannot choose a port or a broadcast destination.
export function createKasaAdapter(io: { connectTcp?: ConnectTcp; createUdpSocket?: () => UdpSocket } = {}): KasaAdapter {
  const connect = io.connectTcp ?? ((host, port) => createConnection({ host, port, family: 4 }));
  const openUdp = io.createUdpSocket ?? (() => createSocket("udp4"));
  let scan: Promise<KasaCandidate[]> | undefined;
  let tcpInFlight = 0;

  async function withTcpSlot<T>(operation: () => Promise<T>): Promise<T> {
    if (tcpInFlight >= maxConcurrentTcp) throw new Error("Kasa concurrent TCP request limit exceeded");
    tcpInFlight++;
    try { return await operation(); } finally { tcpInFlight--; }
  }

  async function readDevice(address: string): Promise<KasaCandidate> {
    return withConnection(connect, address, async request => candidate(await request(sysinfo), address));
  }

  function read(address: string): Promise<KasaCandidate> {
    return withTcpSlot(() => readDevice(address));
  }

  async function power(address: string, key: string, on: boolean): Promise<KasaCandidate> {
    if (!validKey(key)) throw new Error("Invalid Kasa device identity");
    if (typeof on !== "boolean") throw new Error("Invalid Kasa power state");
    // Never reconnect between verifying the intended device and writing to it.
    return withTcpSlot(() => withConnection(connect, address, async request => {
      if (candidate(await request(sysinfo), address).key !== key) throw new Error("Kasa device identity changed");
      const reply = await request({ system: { set_relay_state: { state: on ? 1 : 0 } } });
      const ack = fields(fields(fields(reply).system).set_relay_state);
      if (ack.err_code !== 0) throw new Error("Kasa device rejected the power command");
      const after = candidate(await request(sysinfo), address);
      if (after.key !== key) throw new Error("Kasa device identity changed after the power command");
      if (after.on !== on) throw new Error("Kasa power state was not confirmed");
      return after;
    }));
  }

  async function discover(address?: string): Promise<KasaCandidate[]> {
    if (address !== undefined) return [await read(address)];
    scan ??= broadcast(openUdp).finally(() => { scan = undefined; });
    return (await scan).map((device) => ({ ...device }));
  }
  return { read, discover, power };
}
