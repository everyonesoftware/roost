import { createHash, randomInt } from "node:crypto";
import { createSocket } from "node:dgram";
import type { Socket } from "node:dgram";
import { createRequire } from "node:module";
import { isIPv4 } from "node:net";
import type { Socket as TcpSocket } from "node:net";
import { networkInterfaces } from "node:os";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import type { PairingData } from "hap-controller/lib/protocol/pairing-protocol.js";
import { KasaNetworkSelection, maxKasaNetworks } from "./kasa.js";

export type MysaEndpoint = { address: string; port: number; id: string; featureFlags: number };
export type MysaCandidate = { endpoint: MysaEndpoint; name: string; model?: string; availableToPair: boolean };
export type MysaPairing = Record<string, string>;
const heatingCooling = ["off", "heat", "cool", "auto"] as const;
const displayUnits = ["celsius", "fahrenheit"] as const;
export type MysaReading = {
  temperatureC: number; humidityPercent: number | null; setpointC?: number;
  currentMode?: Exclude<typeof heatingCooling[number], "auto">; targetMode?: typeof heatingCooling[number];
  displayUnits?: typeof displayUnits[number]; heatingThresholdC?: number; coolingThresholdC?: number;
  targetHumidityPercent?: number; fault?: boolean; model?: string; firmwareVersion?: string; hardwareRevision?: string;
};
export interface MysaAdapter {
  discover(networkIds?: readonly string[]): Promise<MysaCandidate[]>;
  verify(candidate: MysaCandidate): Promise<MysaCandidate | undefined>;
  pair(endpoint: MysaEndpoint, pin: string, confirmed?: (pairing: MysaPairing) => void, trace?: (event: string) => void): Promise<MysaPairing>;
  read(endpoint: MysaEndpoint, pairing: MysaPairing, signal?: AbortSignal): Promise<MysaReading>;
  unpair(endpoint: MysaEndpoint, pairing: MysaPairing, confirmed?: () => void): Promise<void>;
}

type TransportOptions = { inventory?: typeof networkInterfaces; openUdp?: () => Socket; retryMs?: number; windowMs?: number; workerMs?: number; fixtureLoopback?: boolean };
type Scope = { id: string; name: string; subnet: string; source: string; network: number; mask: number };
type DnsQuestion = { name: string; type: string; class?: string };
type DnsRecord = DnsQuestion & { ttl: number; data: unknown };
type DnsMessage = { type: string; id: number; questions: DnsQuestion[]; answers: DnsRecord[]; additionals: DnsRecord[] };
type DecodeName = ((bytes: Buffer, offset: number) => string) & { bytes: number };
type Advertisement = MysaCandidate & { status: number };
const require = createRequire(import.meta.url);
const service = "_hap._tcp.local";
const multicast = "224.0.0.251";
const mdnsPort = 5353;
const maxPackets = 256;
const maxRecordsPerPeer = 96;
const maxCandidates = 64;
const accessoryId = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function ipv4Number(address: string): number {
  return address.split(".").reduce((value, octet) => (value << 8) | Number(octet), 0);
}
function ipv4String(value: number): string {
  return [24, 16, 8, 0].map(shift => (value >>> shift) & 255).join(".");
}
function privateIPv4(value: unknown, fixtureLoopback: boolean): value is string {
  if (typeof value !== "string" || !isIPv4(value)) return false;
  const [a, b] = value.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (fixtureLoopback && a === 127);
}

// Mirror Kasa's server-side network selection, including source choice for aliases.
function scopesFor(inventory: ReturnType<typeof networkInterfaces>, fixtureLoopback: boolean): Scope[] {
  const scopes: Scope[] = [];
  for (const [name, entries] of Object.entries(inventory)) {
    for (const iface of entries ?? []) {
      if (iface.family !== "IPv4" || (iface.internal && !fixtureLoopback) || !privateIPv4(iface.address, fixtureLoopback) || !isIPv4(iface.netmask)) continue;
      const source = ipv4Number(iface.address);
      const mask = ipv4Number(iface.netmask);
      const prefix = Math.clz32(~mask);
      if (prefix < 16 || prefix > 30 || mask !== (-1 << (32 - prefix))) continue;
      const network = source & mask;
      if (source === network || source === (network | ~mask)) continue;
      const subnet = `${ipv4String(network)}/${prefix}`;
      const id = createHash("sha256").update(JSON.stringify([name, iface.address, subnet])).digest("hex").slice(0, 32);
      scopes.push({ id, name, subnet, source: iface.address, network, mask });
    }
  }
  const unique = new Map<string, Scope>();
  for (const scope of scopes.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) ||
    (a.network >>> 0) - (b.network >>> 0) || a.mask - b.mask || (ipv4Number(a.source) >>> 0) - (ipv4Number(b.source) >>> 0))) {
    const key = JSON.stringify([scope.name, scope.subnet]);
    if (!unique.has(key)) unique.set(key, scope);
    if (unique.size === maxKasaNetworks) break;
  }
  return [...unique.values()];
}

function eligiblePeer(scope: Scope, address: string, own: ReadonlySet<string>, fixtureLoopback: boolean): boolean {
  if (!privateIPv4(address, fixtureLoopback) || own.has(address)) return false;
  const ip = ipv4Number(address);
  return (ip & scope.mask) === scope.network && ip !== scope.network && ip !== (scope.network | ~scope.mask);
}

const normalizedName = (name: string) => name.replace(/\.$/, "").toLowerCase();
const byte = (value: string | undefined) => /^(?:0|[1-9][0-9]{0,2})$/.test(value ?? "") && Number(value) <= 255 ? Number(value) : undefined;
const validPort = (port: unknown): port is number => typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65_535;
function safeName(value: string): boolean {
  return value.length > 0 && value.length <= 128 && value.trim() === value && !/[\u0000-\u001f\u007f\ufffd\ud800-\udfff]/u.test(value);
}

function parseTxt(data: unknown): Map<string, string> | undefined {
  if (!Array.isArray(data) || data.length > 32) return;
  const fields = new Map<string, string>();
  try {
    for (const item of data) {
      if (!Buffer.isBuffer(item)) return;
      const value = utf8.decode(item);
      const index = value.indexOf("=");
      const key = (index < 0 ? value : value.slice(0, index)).toLowerCase();
      if (!/^[a-z0-9#-]+$/.test(key) || fields.has(key)) return;
      fields.set(key, index < 0 ? "" : value.slice(index + 1));
    }
  } catch { return; }
  return fields;
}

function only<T>(values: readonly T[]): T | undefined { return values.length === 1 ? values[0] : undefined; }

function serviceAdvertisements(address: string, records: DnsRecord[]): Advertisement[] {
  const instances = new Map<string, string>();
  const suffix = `.${service}`;
  for (const record of records) {
    if (record.type !== "PTR" || normalizedName(record.name) !== service || typeof record.data !== "string") continue;
    const instance = normalizedName(record.data);
    const name = record.data.replace(/\.$/, "").slice(0, -suffix.length);
    if (instance.endsWith(suffix) && safeName(name) && !instances.has(instance)) instances.set(instance, name);
  }
  const results: Advertisement[] = [];
  for (const [instance, name] of instances) {
    const matching = records.filter(record => normalizedName(record.name) === instance);
    const srv = only(matching.filter(record => record.type === "SRV"))?.data as { port?: unknown; target?: unknown } | undefined;
    const txt = parseTxt(only(matching.filter(record => record.type === "TXT"))?.data);
    if (!srv || !validPort(srv.port) || typeof srv.target !== "string" || !txt) continue;
    const target = normalizedName(srv.target);
    if (!target.endsWith(".local") || !records.some(record => record.type === "A" && normalizedName(record.name) === target && record.data === address)) continue;
    const id = txt.get("id");
    const status = byte(txt.get("sf"));
    const featureFlags = byte(txt.get("ff"));
    const model = txt.get("md") ?? "";
    if (txt.get("ci") !== "9" || !/^Mysa(?:-|$)/i.test(model) || !id || !accessoryId.test(id) || status === undefined || featureFlags === undefined) continue;
    results.push({ endpoint: { address, port: srv.port, id: id.toUpperCase(), featureFlags }, name,
      ...(safeName(model) && {model}), status, availableToPair: (status & 1) !== 0 });
  }
  return results;
}

function recordKey(record: DnsRecord): string {
  let data = record.data;
  if (record.type === "PTR" && typeof data === "string") data = normalizedName(data);
  if (record.type === "SRV" && data && typeof data === "object" && "target" in data && typeof data.target === "string") {
    data = { ...data, target: normalizedName(data.target) };
  }
  if (record.type === "TXT" && Array.isArray(data)) {
    const fields = parseTxt(data);
    if (fields) {
      // TXT strings are unordered; the accessory's hexadecimal identity is case-insensitive.
      if (fields.has("id")) fields.set("id", fields.get("id")!.toUpperCase());
      data = [...fields].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    }
  }
  return JSON.stringify([record.type, normalizedName(record.name), data]);
}

// dns-packet correctly handles compressed names but some RR decoders do not check RDLENGTH.
// Check framing before allowing those decoded records to establish the accessory identity.
function hasExactDnsEnvelope(bytes: Buffer, decodeName: DecodeName, questions: number, records: number): boolean {
  let offset = 12;
  for (let i = 0; i < questions; i++) {
    decodeName(bytes, offset);
    offset += decodeName.bytes + 4;
  }
  for (let i = 0; i < records; i++) {
    decodeName(bytes, offset);
    offset += decodeName.bytes;
    const type = bytes.readUInt16BE(offset);
    const length = bytes.readUInt16BE(offset + 8);
    offset += 10;
    if (offset + length > bytes.length || (type === 1 && length !== 4)) return false;
    if (type === 12 || type === 33) { // PTR or SRV, respectively
      const prefix = type === 33 ? 6 : 0;
      if (length <= prefix) return false;
      decodeName(bytes, offset + prefix);
      if (prefix + decodeName.bytes !== length) return false;
    }
    offset += length;
  }
  return offset === bytes.length;
}

function collect(scope: Scope, own: ReadonlySet<string>, openUdp: () => Socket, loopback: boolean,
  retryMs: number, windowMs: number, expected?: string): Promise<Advertisement[]> {
  const dns = require("dns-packet") as {
    encode(message: { type: "query"; id: number; questions: DnsQuestion[] }): Buffer;
    decode: ((bytes: Buffer) => DnsMessage) & { bytes: number };
    name: { decode: DecodeName };
  };
  return new Promise((resolve, reject) => {
    const socket = openUdp();
    const transactions = new Set<number>();
    const byPeer = new Map<string, Map<string, DnsRecord> | null>();
    let received = 0;
    let sent = 0;
    let done = false;
    let retry: NodeJS.Timeout | undefined;
    const deadline = setTimeout(() => finish(sent === 2 ? undefined : new Error("Mysa discovery did not send both probes")), windowMs);
    function finish(error?: Error): void {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      clearTimeout(retry);
      try { socket.close(); } catch { /* An unbound or closed socket has no handle to release. */ }
      if (error) reject(error);
      else resolve([...byPeer].flatMap(([peer, records]) => records ? serviceAdvertisements(peer, [...records.values()]) : []));
    }
    function send(): void {
      if (done) return;
      let id: number;
      do { id = randomInt(1, 65_536); } while (transactions.has(id));
      transactions.add(id);
      try {
        socket.send(dns.encode({ type: "query", id, questions: [{ name: service, type: "PTR" }] }), mdnsPort, multicast,
          error => { if (error) finish(new Error("Mysa discovery send failed")); else sent++; });
      } catch { finish(new Error("Mysa discovery send failed")); }
    }
    socket.on("error", () => finish(new Error("Mysa discovery socket failed")));
    socket.once("close", () => finish(new Error("Mysa discovery socket closed")));
    socket.on("message", (bytes, peer) => {
      if (done || peer.family !== "IPv4" || peer.port !== mdnsPort || (expected !== undefined && peer.address !== expected) ||
        !eligiblePeer(scope, peer.address, own, loopback) || bytes.length < 12 || bytes.length > 9000 ||
        !transactions.has(bytes.readUInt16BE(0))) return;
      if (++received > maxPackets) return finish(new Error("Mysa discovery datagram limit exceeded"));
      // Accept successful, untruncated standard mDNS responses (QR; AA is allowed).
      const questions = bytes.readUInt16BE(4);
      const recordCount = bytes.readUInt16BE(6) + bytes.readUInt16BE(8) + bytes.readUInt16BE(10);
      if ((bytes.readUInt16BE(2) & ~0x0400) !== 0x8000 || questions > 1 || recordCount > maxRecordsPerPeer) return;
      try {
        if (!hasExactDnsEnvelope(bytes, dns.name.decode, questions, recordCount)) return;
        const decoded = dns.decode(bytes);
        if (dns.decode.bytes !== bytes.length || decoded.type !== "response" || decoded.questions.some(question =>
          normalizedName(question.name) !== service || question.type !== "PTR" || question.class !== "IN")) return;
        // Some accessories omit the echoed question. The transaction and peer still must match.
        if (!byPeer.has(peer.address)) byPeer.set(peer.address, new Map());
        const records = byPeer.get(peer.address);
        if (!records) return;
        for (const record of [...decoded.answers, ...decoded.additionals]) {
          if (record.class !== "IN" || record.ttl <= 0 || !["PTR", "SRV", "TXT", "A"].includes(record.type)) continue;
          const key = recordKey(record);
          if (!records.has(key)) records.set(key, record);
          if (records.size > maxRecordsPerPeer) { byPeer.set(peer.address, null); break; }
        }
      } catch { /* Ignore malformed datagrams. */ }
    });
    socket.once("listening", () => {
      if (done) return;
      try {
        socket.setMulticastInterface(scope.source);
        socket.setMulticastTTL(1);
        retry = setTimeout(send, retryMs);
        send();
      } catch { finish(new Error("Mysa discovery could not select its local interface")); }
    });
    try { socket.bind(0, scope.source); } catch { finish(new Error("Mysa discovery bind failed")); }
  });
}

function endpointKey(endpoint: MysaEndpoint): string {
  return JSON.stringify([endpoint.address, endpoint.port, endpoint.id, endpoint.featureFlags]);
}
function distinct(reports: Advertisement[]): Advertisement[] {
  const unique = new Map<string, Advertisement>();
  const identities = new Map<string, number>();
  const addresses = new Map<string, number>();
  for (const report of reports) {
    const { address, id } = report.endpoint;
    const key = `${endpointKey(report.endpoint)}/${report.status}`;
    const previous = unique.get(key);
    if (!previous) {
      identities.set(id, (identities.get(id) ?? 0) + 1);
      addresses.set(address, (addresses.get(address) ?? 0) + 1);
    }
    if (!previous || report.name < previous.name) unique.set(key, report);
  }
  return [...unique.values()].filter(({ endpoint }) => identities.get(endpoint.id) === 1 && addresses.get(endpoint.address) === 1)
    .sort((a, b) => (a.endpoint.id < b.endpoint.id ? -1 : 1)).slice(0, maxCandidates);
}

function validateEndpoint(endpoint: MysaEndpoint): MysaEndpoint {
  if (!endpoint || !validPort(endpoint.port) || !Number.isInteger(endpoint.featureFlags) || endpoint.featureFlags < 0 ||
      endpoint.featureFlags > 255 || typeof endpoint.id !== "string" || !accessoryId.test(endpoint.id)) {
    throw new Error("Invalid Mysa HomeKit endpoint");
  }
  return { address: endpoint.address, port: endpoint.port, id: endpoint.id.toUpperCase(), featureFlags: endpoint.featureFlags };
}

function validatedPairing(endpoint: MysaEndpoint, pairing: MysaPairing | PairingData | null): PairingData {
  if (!pairing || typeof pairing !== "object" || !["AccessoryPairingID", "AccessoryLTPK", "iOSDevicePairingID", "iOSDeviceLTSK", "iOSDeviceLTPK"].every(key => Object.hasOwn(pairing, key))) {
    throw new Error("Invalid Mysa HomeKit pairing");
  }
  const { AccessoryPairingID, AccessoryLTPK, iOSDevicePairingID, iOSDeviceLTSK, iOSDeviceLTPK } = pairing;
  const hex = (value: unknown, length: number): value is string => typeof value === "string" && value.length === length && /^[0-9a-f]+$/i.test(value);
  if (!hex(AccessoryPairingID, 34) || !hex(AccessoryLTPK, 64) || !hex(iOSDevicePairingID, 72) || !hex(iOSDeviceLTSK, 128) || !hex(iOSDeviceLTPK, 64) ||
      Buffer.from(AccessoryPairingID, "hex").toString("latin1").toUpperCase() !== endpoint.id ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(Buffer.from(iOSDevicePairingID, "hex").toString("latin1"))) {
    throw new Error("The HomeKit pairing does not belong to the selected Mysa accessory");
  }
  return { AccessoryPairingID, AccessoryLTPK, iOSDevicePairingID, iOSDeviceLTSK, iOSDeviceLTPK };
}

type Work = { operation: "pair"; pin: string } | { operation: "read" | "unpair"; pairing: PairingData };
type Job = Work & { roostMysa: true; endpoint: MysaEndpoint; expiresAt: number };
type Reply<T> = { value: T } | { error: string };
type PairingStage = "pairing" | "transport-recheck" | "worker-start" | "setup-code-check" | "pair-setup-start" | "pair-setup-finish" | "pairing-receipt" | "local-journal";
export class MysaPairingFailure extends Error {
  constructor(readonly stage: PairingStage, readonly outcome: "failed" | "timeout" | "worker-exit", message = "Mysa HomeKit pairing was not confirmed") {
    super(message);
  }
}
type WorkerMessage<T> = Reply<T> | { stage: PairingStage } | { trace: string };
type IpClient = import("hap-controller/lib/transport/ip/http-client.js").default;
// The package is CommonJS with a transpiled default export. Type the narrow IP surface we use.
interface HttpClient {
  verifyPin(pin: string): void;
  startPairing: IpClient["startPairing"];
  finishPairing: IpClient["finishPairing"];
  getLongTermData(): PairingData | null;
  getAccessories(): Promise<{ accessories: unknown }>;
  getCharacteristics(ids: string[]): Promise<{ characteristics: unknown }>;
  listPairings(): Promise<Map<number, Buffer | Buffer[]>>;
  removePairing(id: Buffer): Promise<void>;
  close(): Promise<void>;
}
function runWorker<T>(endpoint: MysaEndpoint, work: Work, timeoutMs: number, signal?: AbortSignal, confirmed?: (value:T) => void, trace?: (event:string) => void): Promise<T> {
  if (signal?.aborted) return Promise.reject(new Error("Mysa HomeKit request cancelled"));
  const expiresAt = performance.now() + timeoutMs;
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { roostMysa: true, endpoint, expiresAt, ...work } satisfies Job,
    env: { ...process.env, DEBUG: "", NODE_DEBUG: "" }, execArgv: [], stdout: true, stderr: true,
  });
  worker.stdout.resume();
  worker.stderr.resume();
  return new Promise((resolve, reject) => {
    let settled = false;
    let reply: Reply<T> | undefined;
    let stage: PairingStage = "worker-start";
    const failure = (message: string, outcome: MysaPairingFailure["outcome"] = "failed") => work.operation === "pair"
      ? new MysaPairingFailure(stage,outcome,message) : new Error(message);
    const abort = () => stop(new Error("Mysa HomeKit request cancelled"));
    const deadline = setTimeout(() => stop(failure("Mysa HomeKit request timed out","timeout")), expiresAt - performance.now());
    function finish(): boolean {
      if (settled) return false;
      settled = true;
      clearTimeout(deadline);
      signal?.removeEventListener("abort", abort);
      return true;
    }
    function stop(error: Error): void {
      if (!finish()) return;
      // The library does not expose cancellation, including during Pair Verify.
      void worker.terminate().then(() => reject(error), () => reject(new Error("Mysa HomeKit worker could not be stopped")));
    }
    worker.on("message", (result: WorkerMessage<T>) => {
      if (settled) return;
      if ("stage" in result) { stage = result.stage; trace?.(`step=${stage} event=phase`); return; }
      if ("trace" in result) { trace?.(`step=${stage} ${result.trace}`); return; }
      // Deliver authenticated completion before waiting for worker shutdown.
      try { if ("value" in result) confirmed?.(result.value); }
      catch { stage = "local-journal"; stop(failure("Could not save the HomeKit acknowledgement")); return; }
      reply = result;
    });
    worker.once("error", () => stop(failure("Mysa HomeKit worker failed","worker-exit")));
    worker.once("exit", (code) => {
      if (!finish()) return;
      if (code !== 0 || !reply) reject(failure("Mysa HomeKit worker exited without a result","worker-exit"));
      else if ("error" in reply) reject(failure(reply.error));
      else resolve(reply.value);
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

const items = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.filter(entry => entry && typeof entry === "object") : [];
const isType = (entry: Record<string, unknown>, type: string) => typeof entry.type === "string" &&
  [type, `${type.padStart(8, "0")}-0000-1000-8000-0026BB765291`].includes(entry.type.toUpperCase());

async function readThermostat(client: HttpClient, endpoint: MysaEndpoint, expiresAt: number): Promise<MysaReading> {
  const database = await client.getAccessories();
  const accessory = only(items(database?.accessories).filter(entry => entry.aid === 1));
  const services = items(accessory?.services);
  const info = only(services.filter(service => isType(service, "3E")));
  const vendor = only(items(info?.characteristics).filter(field => isType(field, "20")))?.value;
  if (typeof vendor !== "string" || !/^(?:mysa|empowered homes(?: inc\.?)?)$/i.test(vendor.trim())) throw new Error("Not a Mysa accessory");
  const thermostat = only(services.filter(service => isType(service, "4A")));
  const allFields = services.flatMap(service => items(service.characteristics));
  function readable(service: typeof thermostat, type: string): number | undefined {
    const field = only(items(service?.characteristics).filter(entry => isType(entry, type)));
    const iid = field?.iid;
    if (typeof iid === "number" && Number.isSafeInteger(iid) && iid > 0 && Array.isArray(field?.perms) && field.perms.includes("pr") &&
        !services.some(service => service.iid === iid) && only(allFields.filter(entry => entry.iid === iid))) return iid;
  }
  const ids = {
    temperature: readable(thermostat, "11"), humidity: readable(thermostat, "10"), setpoint: readable(thermostat, "35"),
    currentMode: readable(thermostat, "F"), targetMode: readable(thermostat, "33"), units: readable(thermostat, "36"),
    heatingThreshold: readable(thermostat, "12"), coolingThreshold: readable(thermostat, "D"),
    targetHumidity: readable(thermostat, "34"), fault: readable(thermostat, "77"),
    model: readable(info, "21"), firmware: readable(info, "52"), hardware: readable(info, "53"),
  };
  if (!ids.temperature) throw new Error("No readable ambient Mysa temperature");
  const required = await client.getCharacteristics([`1.${ids.temperature}`]);
  function valueFrom(rows: ReturnType<typeof items>, iid: number | undefined): unknown {
    if (iid === undefined) return;
    const row = only(rows.filter(entry => entry.aid === 1 && entry.iid === iid));
    if (row && (!Object.hasOwn(row, "status") || row.status === 0)) return row.value;
  }
  const temperatureC = valueFrom(items(required?.characteristics), ids.temperature);
  if (typeof temperatureC !== "number" || !Number.isFinite(temperatureC)) throw new Error("Mysa temperature was not confirmed");
  const optionalIds = Object.values(ids).flatMap(iid => iid === undefined || iid === ids.temperature ? [] : [`1.${iid}`]);
  let rows: ReturnType<typeof items> = [];
  // Worker threads share Node's performance clock. Reserve time for socket cleanup and result delivery.
  const optionalMs = Math.min(750, expiresAt - performance.now() - 150);
  if (optionalIds.length && optionalMs > 0) {
    let cancelTimer = () => {};
    try {
      const result = await Promise.race([client.getCharacteristics(optionalIds),
        new Promise<undefined>(resolve => {
          const timer = setTimeout(resolve, optionalMs);
          cancelTimer = () => clearTimeout(timer);
        })]);
      rows = items(result?.characteristics);
    } catch { /* Optional telemetry must not invalidate the confirmed temperature. */ }
    finally { cancelTimer(); }
  }
  const reading = (iid: number | undefined) => valueFrom(rows, iid);
  function number(iid: number | undefined, min: number, max: number) {
    const value = reading(iid);
    if (typeof value === "number" && value >= min && value <= max) return value;
  }
  function choice<T>(iid: number | undefined, options: readonly T[]) {
    const value = reading(iid);
    return typeof value === "number" && Number.isInteger(value) && value >= 0 ? options[value] : undefined;
  }
  function label(iid: number | undefined, pattern: RegExp) {
    const value = reading(iid);
    if (typeof value === "string" && pattern.test(value) && !value.includes(endpoint.address) &&
        !value.replace(/[^a-z0-9]/gi, "").toUpperCase().includes(endpoint.id.replace(/:/g, "").toUpperCase())) return value;
  }
  const version = /^\d{1,4}(?:[._-]\d{1,4}){1,4}$/;
  const setpointC = number(ids.setpoint, -50, 100);
  const currentMode = choice(ids.currentMode, ["off", "heat", "cool"] as const);
  const targetMode = choice(ids.targetMode, heatingCooling);
  const units = choice(ids.units, displayUnits);
  const heatingThresholdC = number(ids.heatingThreshold, -50, 100);
  const coolingThresholdC = number(ids.coolingThreshold, -50, 100);
  const targetHumidityPercent = number(ids.targetHumidity, 0, 100);
  const fault = choice(ids.fault, [false, true]);
  const model = label(ids.model, /^[a-zA-Z][a-zA-Z0-9 ._+-]{0,47}$/);
  const firmwareVersion = label(ids.firmware, version);
  const hardwareRevision = label(ids.hardware, version);
  return { temperatureC, humidityPercent: number(ids.humidity, 0, 100) ?? null,
    ...(setpointC !== undefined && {setpointC}), ...(currentMode !== undefined && {currentMode}),
    ...(targetMode !== undefined && {targetMode}), ...(units !== undefined && {displayUnits:units}),
    ...(heatingThresholdC !== undefined && {heatingThresholdC}), ...(coolingThresholdC !== undefined && {coolingThresholdC}),
    ...(targetHumidityPercent !== undefined && {targetHumidityPercent}), ...(fault !== undefined && {fault}),
    ...(model !== undefined && {model}), ...(firmwareVersion !== undefined && {firmwareVersion}), ...(hardwareRevision !== undefined && {hardwareRevision}),
  };
}

async function removeOwnPairing(client: HttpClient, pairing: PairingData): Promise<void> {
  const { Types } = require("hap-controller/lib/protocol/pairing-protocol.js") as typeof import("hap-controller/lib/protocol/pairing-protocol.js");
  const own = Buffer.from(pairing.iOSDevicePairingID, "hex");
  const list = await client.listPairings();
  function entries(type: number): Buffer[] {
    const data = list.get(type);
    return data === undefined ? [] : Array.isArray(data) ? data : [data];
  }
  const ids = entries(Types.kTLVType_Identifier);
  const keys = entries(Types.kTLVType_PublicKey);
  const permissions = entries(Types.kTLVType_Permissions);
  const index = ids.findIndex(id => Buffer.isBuffer(id) && id.equals(own));
  if (index < 0 || ids.length !== keys.length || ids.length !== permissions.length ||
      ids.some(id => !Buffer.isBuffer(id) || id.length === 0 || id.length > 36) || new Set(ids.map(id => id.toString("hex"))).size !== ids.length ||
      keys.some(key => !Buffer.isBuffer(key) || key.length !== 32) || !keys[index].equals(Buffer.from(pairing.iOSDeviceLTPK, "hex")) ||
      permissions.some(permission => !Buffer.isBuffer(permission) || permission.length !== 1 || permission[0] > 1) || permissions[index][0] !== 1) {
    throw new Error("Could not confirm Roost's own HomeKit pairing");
  }
  // HAP accessories erase other pairings if the last administrator is removed.
  if (ids.length > 1 && !permissions.some((permission, position) => position !== index && permission[0] === 1)) {
    throw new Error("Removing Roost would also remove other HomeKit pairings");
  }
  await client.removePairing(own);
}

type Headers = { statusCode:number; headers:string[] };
type PairingParser = { execute(data:Buffer): unknown; onHeadersComplete: (response:Headers) => unknown; onMessageComplete: () => unknown };
type PairingConnection = {
  socket?: TcpSocket;
  _open(): Promise<void>;
  _requestClear(data:Buffer, readEvents?:boolean): Promise<unknown>;
  _buildHttpResponseParser(resolve:unknown): PairingParser;
};

function observePairingHttp(trace:(event:string) => void) {
  // These hooks are private to the pinned IP client. This dedicated pairing worker
  // owns the prototype; read/unpair workers never install the hooks. Don't alter I/O or parsing.
  const {default:Connection} = require("hap-controller/lib/transport/ip/http-connection.js") as {default:{prototype:PairingConnection}};
  const proto = Connection.prototype;
  const open = proto._open, request = proto._requestClear, build = proto._buildHttpResponseParser;
  if ([open,request,build].some(hook => typeof hook !== "function")) { trace("event=observer-unavailable"); return; }
  const seen = new WeakSet<TcpSocket>();
  proto._open = function () {
    const opened = open.call(this);
    const socket = this.socket;
    if (socket && !seen.has(socket)) {
      seen.add(socket);
      socket.once("connect", () => trace("event=tcp-connect"));
      socket.once("end", () => trace("event=tcp-peer-end"));
      socket.once("close", () => trace("event=tcp-close"));
      socket.once("error", (error:NodeJS.ErrnoException) => {
        const code = error.code;
        trace(`event=tcp-error code=${code && /^(?:ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|EACCES|EADDRNOTAVAIL|EPIPE)$/.test(code) ? code : "other"}`);
      });
    }
    return opened;
  };
  proto._requestClear = function (...args) {
    trace("event=request-start");
    return request.apply(this,args);
  };
  proto._buildHttpResponseParser = function (resolve) {
    // In this client the clear-text parser is created immediately after socket.write returns.
    trace("event=request-written");
    const parser = build.call(this,resolve);
    const headersComplete = parser.onHeadersComplete, messageComplete = parser.onMessageComplete;
    const execute = parser.execute;
    let received = false;
    parser.execute = function (data) {
      if (!received) { received = true; trace("event=response-bytes"); }
      const result = execute.call(this,data);
      if (result instanceof Error) trace("event=http-parse-error");
      return result;
    };
    parser.onHeadersComplete = function (response) {
      const names = response.headers.filter((_,index)=>index % 2 === 0).map(name=>name.toLowerCase());
      const framing = names.includes("transfer-encoding") ? "transfer-encoding" : names.includes("content-length") ? "content-length" : "none";
      const status = Number.isInteger(response.statusCode) && response.statusCode >= 100 && response.statusCode <= 999 ? response.statusCode : 0;
      trace(`event=http-headers status=${status} framing=${framing}`);
      return headersComplete.call(this,response);
    };
    parser.onMessageComplete = function () {
      trace("event=http-complete");
      return messageComplete.call(this);
    };
    return parser;
  };
}

async function execute(job: Job, progress: (stage: PairingStage) => void, trace:(event:string) => void): Promise<MysaPairing | MysaReading | void> {
  // Load only the pinned IP client, never its top-level BLE entry point.
  const { default: Client } = require("hap-controller/lib/transport/ip/http-client.js") as {
    default: new (id: string, address: string, port: number, pairing: PairingData | undefined, options: { usePersistentConnections: boolean }) => HttpClient;
  };
  const pairing = job.operation === "pair" ? undefined : validatedPairing(job.endpoint, job.pairing);
  const { id, address, port, featureFlags } = job.endpoint;
  const client = new Client(id, address, port, pairing, { usePersistentConnections: true });
  try {
    if (job.operation === "pair") {
      observePairingHttp(trace);
      const { PairMethods } = require("hap-controller/lib/protocol/pairing-protocol.js") as typeof import("hap-controller/lib/protocol/pairing-protocol.js");
      progress("setup-code-check");
      client.verifyPin(job.pin);
      // The pinned client's pairSetup is startPairing followed by finishPairing on the same connection.
      progress("pair-setup-start");
      trace(featureFlags & 1 ? "event=method-with-auth" : "event=method-standard");
      const setup = await client.startPairing(featureFlags & 1 ? PairMethods.PairSetupWithAuth : PairMethods.PairSetup);
      progress("pair-setup-finish");
      await client.finishPairing(setup, job.pin);
      progress("pairing-receipt");
      return { ...validatedPairing(job.endpoint, client.getLongTermData()) };
    }
    // The IP client's encrypted request authenticates the stored accessory identity and key before any operation.
    if (job.operation === "unpair" && pairing) return await removeOwnPairing(client, pairing);
    if (job.operation === "read") return await readThermostat(client, job.endpoint, job.expiresAt);
    throw new Error("Unsupported Mysa HomeKit request");
  } finally { await client.close(); }
}

if (!isMainThread && workerData?.roostMysa === true && parentPort) {
  const port = parentPort;
  function send(reply: Reply<unknown>): void {
    port.postMessage(reply);
    // Pair Verify can fail before the library adopts the socket into its client.
    // Exit this dedicated worker even if such a socket is still open.
    setImmediate(() => process.exit(0));
  }
  void execute(workerData, stage => port.postMessage({ stage }), trace => port.postMessage({ trace })).then(value => send({ value }), () => {
    // Never forward library errors, wire payloads, or pairing materials to application logs.
    send({ error: workerData.operation === "pair" ? "Mysa HomeKit pairing was not confirmed; check pairing status before retrying"
      : workerData.operation === "unpair" ? "Mysa HomeKit could not safely remove Roost's pairing" : "Mysa HomeKit could not confirm an ambient reading" });
  });
}

export function createMysaAdapter(): MysaAdapter {
  return createMysaTransport();
}

// Explicit fixture seam; the production factory cannot override interfaces, sockets, or timeouts.
export function createMysaTransport({ inventory = networkInterfaces, openUdp = () => createSocket("udp4"), retryMs = 1_800,
  windowMs = 3_600, workerMs = 15_000, fixtureLoopback = false }: TransportOptions = {}): MysaAdapter {
  type Verification = { expires: number; used: boolean };
  type AdvertisementEvidence = { key: string; status: number; verification?: Verification };
  const evidence = new WeakMap<MysaEndpoint, AdvertisementEvidence>();
  function expose({ endpoint, name, model, availableToPair, status }: Advertisement, verification?: Verification): MysaCandidate {
    const copy = { ...endpoint };
    evidence.set(copy, { key: endpointKey(endpoint), status, verification });
    return { endpoint: copy, name, ...(model && {model}), availableToPair };
  }
  function localNetworks() {
    const current = inventory();
    const own = new Set(Object.values(current).flatMap(entries => (entries ?? []).map(entry => entry.address)));
    return { own, scopes: scopesFor(current, fixtureLoopback) };
  }
  function localEndpoint(endpoint: MysaEndpoint) {
    const valid = validateEndpoint(endpoint);
    const { own, scopes } = localNetworks();
    const matching = scopes.filter(scope => eligiblePeer(scope, valid.address, own, fixtureLoopback));
    if (!matching.length) throw new Error("Mysa requires a private on-link IPv4 unicast address");
    return { valid, own, matching };
  }
  async function scan(scopes: Scope[], own: ReadonlySet<string>, peer?: string): Promise<Advertisement[]> {
    if (!scopes.length) return [];
    const results = await Promise.allSettled(scopes.map(scope => collect(scope, own, openUdp, fixtureLoopback, retryMs, windowMs, peer)));
    if (results.every(result => result.status === "rejected")) throw new Error("Mysa discovery failed on the selected local networks");
    return distinct(results.flatMap(result => result.status === "fulfilled" ? result.value : []));
  }
  async function recheck(endpoint: MysaEndpoint): Promise<Advertisement | undefined> {
    const { valid, own, matching } = localEndpoint(endpoint);
    // Repeat a multicast PTR request only on matching links, and consider only replies from this peer.
    return (await scan(matching, own, valid.address)).find(report => endpointKey(report.endpoint) === endpointKey(valid));
  }
  let discovery: { key: string; reports: Promise<Advertisement[]> } | undefined;
  return {
    async discover(networkIds) {
      const { own, scopes } = localNetworks();
      const selected = networkIds === undefined ? scopes : scopes.filter(scope => networkIds.includes(scope.id));
      if (networkIds !== undefined && (!selected.length || selected.length !== networkIds.length)) {
        throw new KasaNetworkSelection("Select current Mysa networks from this server");
      }
      const key = JSON.stringify(selected.map(scope => scope.id));
      if (discovery && discovery.key !== key) throw new Error("Mysa discovery is already in progress");
      discovery ??= { key, reports: scan(selected, own).finally(() => { discovery = undefined; }) };
      return (await discovery.reports).map(report => expose(report));
    },
    async verify(candidate) {
      if (!candidate || typeof candidate.availableToPair !== "boolean") return;
      const original = evidence.get(candidate.endpoint);
      if (original?.verification) original.verification.used = true;
      const report = await recheck(candidate.endpoint);
      if (!report || report.availableToPair !== candidate.availableToPair) return;
      const key = endpointKey(report.endpoint);
      if (original && (original.key !== key || original.status !== report.status)) return;
      const verification = report.availableToPair ? { expires: performance.now() + 2_000, used: false } : undefined;
      evidence.set(candidate.endpoint, { key, status: report.status, verification });
      return expose(report, verification);
    },
    async pair(endpoint, pin, confirmed, trace) {
      const { valid } = localEndpoint(endpoint);
      if (typeof pin !== "string" || !/^\d{3}-\d{2}-\d{3}$/.test(pin)) throw new Error("Expected a HomeKit setup code");
      const original = evidence.get(endpoint);
      const unconfirmed = () => new MysaPairingFailure("transport-recheck","failed","The selected Mysa identity and pairing availability could not be confirmed");
      if (original && original.key !== endpointKey(valid)) throw unconfirmed();
      if (original?.verification) {
        // The route verifies the accessory, then rechecks the actor immediately before calling pair.
        // Consume that short-lived result without another asynchronous scan after the actor check.
        if (original.verification.used || performance.now() > original.verification.expires) throw unconfirmed();
        original.verification.used = true;
      } else {
        const report = await recheck(valid);
        if (!report?.availableToPair || (original && original.status !== report.status)) throw unconfirmed();
        localEndpoint(valid);
      }
      return runWorker<MysaPairing>(valid, { operation: "pair", pin }, workerMs, undefined, confirmed,trace);
    },
    async read(endpoint, pairing, signal) {
      const { valid } = localEndpoint(endpoint);
      return runWorker<MysaReading>(valid, { operation: "read", pairing: validatedPairing(valid, pairing) }, workerMs, signal);
    },
    async unpair(endpoint, pairing, confirmed) {
      const { valid } = localEndpoint(endpoint);
      await runWorker<void>(valid, { operation: "unpair", pairing: validatedPairing(valid, pairing) }, workerMs, undefined, confirmed);
    },
  };
}
