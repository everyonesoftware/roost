import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import type { Socket as UdpSocket } from "node:dgram";
import { createConnection, isIPv4 } from "node:net";
import type { Socket } from "node:net";
import { networkInterfaces } from "node:os";

export type KasaCandidate = { key: string; address: string; name: string; model: string; kind: "switch"; on: boolean; outlet?: number; parentKey?: string };
export type KasaNetwork = { id: string; name: string; subnet: string };
type Target = KasaCandidate & { childId?: string };
type InterfaceInventory = ReturnType<typeof networkInterfaces>;
type NetworkScope = KasaNetwork & { source: string; destination: string; network: number; mask: number };

export interface KasaAdapter {
  discover(address?: string, networkIds?: readonly string[]): Promise<KasaCandidate[]>;
  listNetworks?(): KasaNetwork[];
  read(address: string, key?: string): Promise<KasaCandidate>;
  readAll?(address: string): Promise<KasaCandidate[]>;
  power(address: string, key: string, on: boolean, beforeWrite?: (current: boolean) => void | Promise<void>): Promise<KasaCandidate>;
}

const port = 9999;
const maxPayload = 16 * 1024;
const tcpDeadlineMs = 1500;
const udpDeadlineMs = 900;
export const maxKasaNetworks = 16;
const maxDiscoveryPackets = 256;
const maxDiscoveryDevices = 64;
const maxConcurrentTcp = 32;
export class KasaTcpCapacity extends Error {}
export class KasaNetworkSelection extends Error {}
const sysinfo = { system: { get_sysinfo: {} } };
const utf8 = new TextDecoder("utf-8", { fatal: true });

type ConnectTcp = (address: string, port: number) => Socket;

function ipv4Number(address: string): number {
  return address.split(".").reduce((value, octet) => (value << 8) | Number(octet), 0);
}

function privateIPv4(value: unknown): value is string {
  if (typeof value !== "string" || !isIPv4(value)) return false;
  const [a, b] = value.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function kasaHost(value: unknown): value is string {
  // Be conservative where the destination subnet mask is not known.
  return privateIPv4(value) && !value.endsWith(".0") && !value.endsWith(".255");
}

function interfaceBoundaries(inventory: InterfaceInventory): Set<number> {
  const boundaries = new Set<number>();
  for (const interfaces of Object.values(inventory)) {
    for (const iface of interfaces ?? []) {
      if (iface.family !== "IPv4") continue;
      const mask = ipv4Number(iface.netmask);
      if (mask === 0 || mask === -1 || mask === -2) continue; // Ignore /0, /32, and /31.
      const network = ipv4Number(iface.address) & mask;
      boundaries.add(network);
      boundaries.add(network | ~mask);
    }
  }
  return boundaries;
}

export function isKasaAddress(value: unknown): value is string {
  return kasaHost(value) && !interfaceBoundaries(networkInterfaces()).has(ipv4Number(value));
}

function ipv4String(value: number): string {
  return [24, 16, 8, 0].map(shift => (value >>> shift) & 255).join(".");
}

function networkScopes(inventory: InterfaceInventory): NetworkScope[] {
  const scopes: NetworkScope[] = [];
  for (const [name, entries] of Object.entries(inventory)) {
    for (const iface of entries ?? []) {
      if (iface.family !== "IPv4" || iface.internal || !privateIPv4(iface.address) || !isIPv4(iface.netmask)) continue;
      const source = ipv4Number(iface.address);
      const mask = ipv4Number(iface.netmask);
      const prefix = Math.clz32(~mask);
      // Only contiguous /16–/30 masks: bound the scope and require a real broadcast address.
      if (prefix < 16 || prefix > 30 || mask !== (-1 << (32 - prefix))) continue;
      const network = source & mask;
      const broadcast = network | ~mask;
      if (source === network || source === broadcast) continue;
      const destination = ipv4String(broadcast);
      const subnet = `${ipv4String(network)}/${prefix}`;
      const id = createHash("sha256").update(JSON.stringify([name, iface.address, subnet])).digest("hex").slice(0, 32);
      scopes.push({ id, name, subnet, source: iface.address, destination, network, mask });
    }
  }
  // One probe per interface/subnet. Select the same source even if the OS changes address order.
  const unique = new Map<string, NetworkScope>();
  for (const scope of scopes.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) ||
    (a.network >>> 0) - (b.network >>> 0) || a.mask - b.mask || (ipv4Number(a.source) >>> 0) - (ipv4Number(b.source) >>> 0))) {
    const key = JSON.stringify([scope.name, scope.subnet]);
    if (!unique.has(key)) unique.set(key, scope);
    if (unique.size === maxKasaNetworks) break;
  }
  return [...unique.values()];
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

function candidates(body: unknown, address: string): Target[] {
  const data = fields(fields(fields(body).system).get_sysinfo);
  const types = [data.mic_type, data.type].filter((type) => type !== undefined);
  if (data.err_code !== 0 || !types.length || types.some((type) => type !== "IOT.SMARTPLUGSWITCH")) {
    throw new Error("Not a supported legacy Kasa switch");
  }
  const { deviceId: key, alias, model, relay_state: relay } = data;
  if (!validKey(key) || !boundedString(model, 96) || !model.trim()) {
    throw new Error("Invalid Kasa switch information");
  }
  const base = { address, model: model.trim(), kind: "switch" as const };
  if (/^EP40(?:\([A-Z]+\))?$/.test(base.model)) {
    if (data.child_num !== 2 || !Array.isArray(data.children) || data.children.length !== 2) throw new Error("Invalid EP40 outlet list");
    const outlets = data.children.map(value => {
      const { id, state, alias } = fields(value);
      const outlet = id === key + "00" ? 1 : id === key + "01" ? 2 : 0;
      if (!outlet || typeof id !== "string" || (state !== 0 && state !== 1)) throw new Error("Invalid EP40 outlet");
      const name = boundedString(alias, 128) && alias.trim() ? alias.trim() : `Outlet ${outlet}`;
      // NUL reserves a disjoint namespace: legacy device IDs cannot contain it.
      return { ...base, key: `\0${JSON.stringify([key, id])}`, parentKey: key, childId: id, outlet, name, on: state === 1 };
    }).sort((a, b) => a.outlet - b.outlet);
    if (outlets[0].outlet === outlets[1].outlet) throw new Error("Duplicate EP40 outlet");
    return outlets;
  }
  if ((data.child_num !== undefined && data.child_num !== 0) || data.children !== undefined || (relay !== 0 && relay !== 1)) {
    throw new Error("Not a supported legacy Kasa switch");
  }
  const name = boundedString(alias, 128) && alias.trim() ? alias.trim() : base.model;
  return [{ ...base, key, name, on: relay === 1 }];
}

function selected(devices: Target[], key?: string): Target {
  const device = key === undefined && devices.length === 1 ? devices[0] : devices.find(device => device.key === key);
  if (!device) throw new Error("Kasa device identity changed or outlet selection is missing");
  return device;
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

function broadcast(createUdpSocket: () => UdpSocket, scope: NetworkScope, boundaries: ReadonlySet<number>): Promise<Map<string, KasaCandidate[]>> {
  return new Promise((resolve, reject) => {
    const socket = createUdpSocket();
    const devices = new Map<string, KasaCandidate[]>();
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
      else resolve(devices);
    }

    socket.on("error", () => finish(new Error("Kasa UDP discovery failed")));
    socket.once("close", () => finish(new Error("Kasa UDP discovery socket closed")));
    socket.on("message", (message, peer) => {
      if (done) return;
      if (++received > maxDiscoveryPackets) return finish(new Error("Kasa discovery datagram limit exceeded"));
      if (peer.family !== "IPv4" || !message.length || message.length > maxPayload || !kasaHost(peer.address) || peer.address === scope.source) return;
      const peerAddress = ipv4Number(peer.address);
      if ((peerAddress & scope.mask) !== scope.network || boundaries.has(peerAddress)) return;
      let group: KasaCandidate[];
      try { group = candidates(decode(message), peer.address); } catch { return; }
      const pair = JSON.stringify([peer.address, group.map(device => device.key)]);
      if (devices.has(pair)) return;
      if (devices.size >= maxDiscoveryDevices) return finish(new Error("Kasa discovery device limit exceeded"));
      devices.set(pair, group);
    });
    socket.once("listening", () => {
      if (done) return;
      try {
        socket.setBroadcast(true);
        // Exactly one read probe; the destination is derived from the bound interface's mask.
        socket.send(encode(sysinfo), port, scope.destination, (error) => {
          if (error) finish(new Error("Kasa UDP discovery send failed"));
          else sent = true;
        });
      } catch {
        finish(new Error("Kasa UDP discovery send failed"));
      }
    });
    try { socket.bind(0, scope.source); } catch { finish(new Error("Kasa UDP discovery bind failed")); }
  });
}

async function scanNetworks(openUdp: () => UdpSocket, scopes: NetworkScope[], boundaries: ReadonlySet<number>): Promise<KasaCandidate[]> {
  if (!scopes.length) return [];
  const reports = await Promise.allSettled(scopes.map(scope => broadcast(openUdp, scope, boundaries)));
  const groups = new Map<string, KasaCandidate[]>();
  let completed = false;
  for (const report of reports) {
    if (report.status === "rejected") continue;
    completed = true;
    for (const [pair, group] of report.value) if (!groups.has(pair)) groups.set(pair, group);
  }
  if (!completed) throw (reports[0] as PromiseRejectedResult).reason;
  // Resolve conflicts once across all successful interfaces, including ambiguity
  // already observed inside a single interface. Exact repeated reports count once.
  const identities = new Map<string, number>();
  const addresses = new Map<string, number>();
  for (const [{ key, parentKey, address }] of groups.values()) {
    const identity = parentKey ?? key;
    identities.set(identity, (identities.get(identity) ?? 0) + 1);
    addresses.set(address, (addresses.get(address) ?? 0) + 1);
  }
  return [...groups.values()].filter(([{ key, parentKey, address }]) =>
    identities.get(parentKey ?? key) === 1 && addresses.get(address) === 1).slice(0, maxDiscoveryDevices).flat();
}

// Socket factories are exercised by disposable fixtures; callers cannot choose a port or a broadcast destination.
export function createKasaAdapter(io: { connectTcp?: ConnectTcp; createUdpSocket?: () => UdpSocket; networkInterfaces?: typeof networkInterfaces } = {}): KasaAdapter & { listNetworks(): KasaNetwork[] } {
  const connect = io.connectTcp ?? ((host, port) => createConnection({ host, port, family: 4 }));
  const openUdp = io.createUdpSocket ?? (() => createSocket("udp4"));
  const inventory = io.networkInterfaces ?? networkInterfaces;
  let scan: { key: string; result: Promise<KasaCandidate[]> } | undefined;
  let tcpInFlight = 0;

  async function withTcpSlot<T>(operation: () => Promise<T>): Promise<T> {
    if (tcpInFlight >= maxConcurrentTcp) throw new KasaTcpCapacity("Kasa concurrent TCP request limit exceeded");
    tcpInFlight++;
    try { return await operation(); } finally { tcpInFlight--; }
  }

  function readAll(address: string): Promise<Target[]> {
    return withTcpSlot(() => withConnection(connect, address, async request => candidates(await request(sysinfo), address)));
  }

  async function read(address: string, key?: string): Promise<KasaCandidate> {
    return selected(await readAll(address), key);
  }

  async function power(address: string, identity: unknown, on: boolean, beforeWrite?: (current: boolean) => void | Promise<void>): Promise<KasaCandidate> {
    if (typeof identity !== "string" || !(identity.startsWith("\0[") ? identity.length <= 530 : validKey(identity))) throw new Error("Invalid Kasa device identity");
    const key = identity;
    if (typeof on !== "boolean") throw new Error("Invalid Kasa power state");
    // Never reconnect between verifying the intended device and writing to it.
    return withTcpSlot(() => withConnection(connect, address, async request => {
      const before = selected(candidates(await request(sysinfo), address), key);
      if (beforeWrite) await beforeWrite(before.on);
      const command = { system: { set_relay_state: { state: on ? 1 : 0 } } };
      const reply = await request(before.childId ? { context: { child_ids: [before.childId] }, ...command } : command);
      const ack = fields(fields(fields(reply).system).set_relay_state);
      if (ack.err_code !== 0) throw new Error("Kasa device rejected the power command");
      // Return the verified physical state even when the relay did not change.
      // The caller records that observation before rejecting the command result.
      return selected(candidates(await request(sysinfo), address), key);
    }));
  }

  function listNetworks(): KasaNetwork[] {
    return networkScopes(inventory()).map(({ id, name, subnet }) => ({ id, name, subnet }));
  }

  async function discover(address?: string, networkIds?: readonly string[]): Promise<KasaCandidate[]> {
    if (address !== undefined && networkIds !== undefined) throw new KasaNetworkSelection("Choose a device address or networks, not both");
    if (address !== undefined) return readAll(address);
    const interfaces = inventory();
    let scopes = networkScopes(interfaces);
    if (networkIds !== undefined) {
      const selected = new Set(networkIds);
      scopes = scopes.filter(({ id }) => selected.has(id));
      if (!scopes.length || scopes.length !== networkIds.length) throw new KasaNetworkSelection("Select current Kasa networks from this server");
    }
    const key = JSON.stringify(scopes.map(({ id }) => id));
    if (scan && scan.key !== key) throw new Error("A Kasa discovery is already in progress");
    scan ??= { key, result: scanNetworks(openUdp, scopes, interfaceBoundaries(interfaces)).finally(() => { scan = undefined; }) };
    return (await scan.result).map((device) => ({ ...device }));
  }
  return { read, readAll, discover, power, listNetworks };
}
