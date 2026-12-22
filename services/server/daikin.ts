import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import type { Socket } from "node:dgram";
import { get } from "node:http";
import type { ClientRequest, IncomingMessage, RequestOptions } from "node:http";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { createKasaAdapter, isKasaAddress, maxKasaNetworks } from "./kasa.js";
import type { KasaNetwork } from "./kasa.js";

export type DaikinEndpoint = { address: string; key: string; name: string };
export type DaikinReading = { temperature_c: number | null; outdoor_temperature_c: number | null; setpoint_c: number | null; power_on: boolean; reported_mode: string | null };
export type DaikinAdapter = {
  listNetworks(): KasaNetwork[];
  discover(networkIds?: readonly string[], signal?: AbortSignal): Promise<DaikinEndpoint[]>;
  read(address: string, expectedKey?: string, signal?: AbortSignal): Promise<DaikinEndpoint & DaikinReading>;
};
export class DaikinNetworkSelection extends Error {}

const basicPath = "/common/basic_info";
const sensorPath = "/aircon/get_sensor_info";
const controlPath = "/aircon/get_control_info";
const maxBody = 8 * 1024;
const maxDiscoveryPackets = 256;
const maxDiscoveryCandidates = 64;
const discoveryProbe = Buffer.from("DAIKIN_UDP/common/basic_info", "ascii");
const modes = new Map([
  ["0", "auto"], ["1", "auto"], ["2", "dry"], ["3", "cool"], ["4", "heat"], ["6", "fan"], ["7", "auto"],
]);
const utf8 = new TextDecoder("utf-8", { fatal: true });
type Fields = Map<string, string>;
type ReadPath = typeof basicPath | typeof sensorPath | typeof controlPath;
type Get = (url: URL, options: RequestOptions, callback: (res: IncomingMessage) => void) => ClientRequest;

function parseFields(bytes: Buffer): Fields {
  const fields: Fields = new Map();
  for (const entry of utf8.decode(bytes).trim().split(",")) {
    const at = entry.indexOf("=");
    const name = entry.slice(0, at);
    if (at < 1 || !/^[a-zA-Z0-9_]+$/.test(name) || fields.has(name)) throw new Error();
    fields.set(name, entry.slice(at + 1));
  }
  if (fields.get("ret") !== "OK") throw new Error();
  return fields;
}

function safeName(value: string | undefined, address: string, mac: string): string {
  try {
    const decoded = decodeURIComponent(value ?? "");
    const name = decoded.trim();
    if (name && Buffer.byteLength(name) <= 120 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>]/u.test(decoded) &&
        !name.includes(address) && !name.replace(/[:.\s-]/gu, "").toUpperCase().includes(mac)) return name;
  } catch { /* A malformed name does not invalidate the device's identity. */ }
  return "Daikin air conditioner";
}

function identify(fields: Fields, address: string): { endpoint: DaikinEndpoint; firmware: string | undefined } {
  const raw = fields.get("mac");
  if (fields.get("type") !== "aircon" || fields.get("protocol")?.toUpperCase() === "DGC" || fields.get("en_secure") === "1" ||
      !raw || !/^[a-f0-9]{12}$/i.test(raw) || raw === "000000000000" || (parseInt(raw.slice(0, 2), 16) & 1)) throw new Error();
  const mac = raw.toUpperCase();
  // Stable across address/name changes; do not return the hardware address itself.
  const key = createHash("sha256").update(`roost:daikin:${mac}`).digest("hex");
  return { endpoint: { address, key, name: safeName(fields.get("name"), address, mac) }, firmware: fields.get("ver") };
}

function temperature(value: string | undefined): number | null {
  if (value === undefined || ["", "-", "--", "M"].includes(value)) return null;
  const number = Number(value);
  if (!/^-?\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(number)) throw new Error();
  return number;
}

function canceled(): Error {
  return new DOMException("Daikin operation canceled", "AbortError");
}

async function getFields(request: Get, address: string, path: ReadPath, timeoutMs: number, caller?: AbortSignal): Promise<Fields> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    request(new URL(path, `http://${address}`), { agent: false, method: "GET", signal }, resolve).once("error", reject);
  });
  try {
    if (response.statusCode !== 200) throw new Error();
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > maxBody) throw new Error();
      chunks.push(chunk);
    }
    if (signal.aborted || !response.complete) throw new Error();
    return parseFields(Buffer.concat(chunks, bytes));
  } finally {
    response.destroy();
  }
}

function ipv4Number(address: string): number {
  return address.split(".").reduce((number, octet) => (number << 8) | Number(octet), 0);
}

function subnetScope(subnet: string) {
  // Derived only from Kasa's enumerated private, contiguous /16–/30 subnets.
  const [network, prefix] = subnet.split("/");
  const base = ipv4Number(network);
  const mask = -1 << (32 - Number(prefix));
  const last = base | ~mask;
  const broadcast = [24, 16, 8, 0].map(shift => (last >>> shift) & 255).join(".");
  return { base, mask, last, broadcast };
}

function unambiguous(candidates: Iterable<DaikinEndpoint>): DaikinEndpoint[] {
  const devices = [...candidates];
  const keys = new Map<string, number>();
  const addresses = new Map<string, number>();
  for (const { address, key } of devices) {
    keys.set(key, (keys.get(key) ?? 0) + 1);
    addresses.set(address, (addresses.get(address) ?? 0) + 1);
  }
  return devices.filter(({ address, key }) => keys.get(key) === 1 && addresses.get(address) === 1);
}

function scan(socket: Socket, selected: ReturnType<typeof subnetScope>[], excluded: Set<number>, duration: number, signal?: AbortSignal): Promise<DaikinEndpoint[]> {
  return new Promise((resolve, reject) => {
    const destinations = new Set(selected.map(scope => scope.broadcast));
    const candidates = new Map<string, DaikinEndpoint>();
    let packets = 0;
    let pending = destinations.size;
    let sent = false;
    let done = false;
    const unavailable = () => new Error("Daikin UDP discovery failed");
    const timer = setTimeout(() => finish(sent ? undefined : unavailable()), duration);
    const onAbort = () => finish(canceled());
    const onError = () => finish(unavailable());
    function finish(error?: Error) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.off("message", onMessage).off("listening", onListening);
      const complete = () => {
        socket.off("error", onError).off("close", onError);
        if (error) reject(error);
        else if (signal?.aborted) reject(canceled());
        else resolve(unambiguous(candidates.values()));
      };
      try { socket.close(complete); } catch { complete(); }
    }

    function onMessage(bytes: Buffer, peer: { address: string; family: string }) {
      if (done) return;
      if (++packets > maxDiscoveryPackets) return finish(new Error("Daikin discovery datagram limit exceeded"));
      const { address } = peer;
      if (peer.family !== "IPv4" || !bytes.length || bytes.length > maxBody || !isIPv4(address) || address.endsWith(".0") || address.endsWith(".255")) return;
      const numericAddress = ipv4Number(address);
      if (excluded.has(numericAddress) || !selected.some(({ base, mask }) => (numericAddress & mask) === base)) return;
      let endpoint: DaikinEndpoint;
      try { ({ endpoint } = identify(parseFields(bytes), address)); } catch { return; }
      const pair = `${address}/${endpoint.key}`;
      if (candidates.has(pair)) return;
      if (candidates.size >= maxDiscoveryCandidates) return finish(new Error("Daikin discovery candidate limit exceeded"));
      candidates.set(pair, endpoint);
    }

    function onSent(error: Error | null) {
      if (done) return;
      if (!error) sent = true;
      if (--pending === 0 && !sent) finish(unavailable());
    }

    function onListening() {
      if (done) return;
      try { socket.setBroadcast(true); } catch { return finish(unavailable()); }
      for (const destination of destinations) {
        if (done) break;
        try { socket.send(discoveryProbe, 30050, destination, onSent); }
        catch { onSent(unavailable()); }
      }
    }

    socket.on("error", onError).once("close", onError).on("message", onMessage).once("listening", onListening);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) return onAbort();
    // Legacy adapters reply to a fixed port; the peer's source port varies.
    try { socket.bind(30000, "0.0.0.0"); } catch { finish(unavailable()); }
  });
}

export function createDaikinAdapter(io: { request?: Get; httpDeadlineMs?: number;
  createUdpSocket?: () => Socket; networkInterfaces?: typeof networkInterfaces; discoveryMs?: number } = {}): DaikinAdapter {
  const request = io.request ?? get;
  const inventory = io.networkInterfaces ?? networkInterfaces;
  const listNetworks = createKasaAdapter({ networkInterfaces: inventory }).listNetworks;
  let running: { result: Promise<DaikinEndpoint[]>; signal?: AbortSignal } | undefined;

  async function discover(networkIds?: readonly string[], signal?: AbortSignal): Promise<DaikinEndpoint[]> {
    if (signal?.aborted) throw canceled();
    const interfaces = inventory();
    const networks = createKasaAdapter({ networkInterfaces: () => interfaces }).listNetworks();
    if (networkIds !== undefined && (!Array.isArray(networkIds) || networkIds.length < 1 || networkIds.length > maxKasaNetworks)) {
      throw new DaikinNetworkSelection("Select current Daikin networks from this server");
    }
    const ids = networkIds === undefined ? undefined : new Set(networkIds);
    const selected = ids === undefined ? networks : networks.filter(network => ids.has(network.id));
    if (networkIds !== undefined && selected.length !== networkIds.length) throw new DaikinNetworkSelection("Select current Daikin networks from this server");
    if (!selected.length) return [];

    // Only one wildcard listener can own UDP 30000. A superseded scan releases it first.
    if (running?.signal?.aborted) await running.result.catch(() => {});
    if (signal?.aborted) throw canceled();
    if (running) throw new Error("A Daikin discovery is already in progress");
    const excluded = new Set<number>();
    for (const net of networks.map(({ subnet }) => subnetScope(subnet))) {
      excluded.add(net.base);
      excluded.add(net.last);
    }
    for (const entries of Object.values(interfaces)) {
      for (const entry of entries ?? []) if (entry.family === "IPv4") excluded.add(ipv4Number(entry.address));
    }
    const socket = io.createUdpSocket ? io.createUdpSocket() : createSocket("udp4");
    const result = scan(socket, selected.map(({ subnet }) => subnetScope(subnet)), excluded, io.discoveryMs ?? 1000, signal)
      .finally(() => { running = undefined; });
    running = { result, signal };
    return result;
  }

  async function read(address: string, expectedKey?: string, signal?: AbortSignal): Promise<DaikinEndpoint & DaikinReading> {
    if (signal?.aborted) throw canceled();
    if (!isKasaAddress(address)) throw new Error("Daikin requires a private IPv4 unicast address");

    async function query<T>(path: ReadPath, label: string, parse: (fields: Fields) => T): Promise<T> {
      if (signal?.aborted) throw canceled();
      try { return parse(await getFields(request, address, path, io.httpDeadlineMs ?? 1500, signal)); }
      catch {
        if (signal?.aborted) throw canceled();
        throw new Error(`Could not verify Daikin ${label} response`);
      }
    }

    const identity = () => query(basicPath, "identity", fields => identify(fields, address));
    const before = await identity();
    if (expectedKey !== undefined && expectedKey !== before.endpoint.key) throw new Error("Daikin adapter identity changed");
    const climate = await query(sensorPath, "sensor", fields => ({
      temperature_c: temperature(fields.get("htemp")),
      outdoor_temperature_c: temperature(fields.get("otemp")),
    }));
    const status = await query(controlPath, "control status", fields => {
      const power = fields.get("pow");
      if (power !== "0" && power !== "1") throw new Error();
      return {
        setpoint_c: temperature(fields.get("stemp")),
        power_on: power === "1",
        reported_mode: modes.get(fields.get("mode") ?? "") ?? null,
      };
    });
    const after = await identity();
    if (before.endpoint.key !== after.endpoint.key || before.firmware !== after.firmware) throw new Error("Daikin adapter identity changed");
    return { ...after.endpoint, ...climate, ...status };
  }

  return {
    listNetworks, discover, read,
  };
}
