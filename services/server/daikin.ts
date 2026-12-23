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
export type DaikinReading = {
  temperature_c: number | null; outdoor_temperature_c: number | null; setpoint_c: number | null; power_on: boolean; reported_mode: string | null;
  fan_setting?: number | "auto" | "quiet"; swing_mode?: "off" | "vertical" | "horizontal" | "both";
  humidity_percent?: number; target_humidity_percent?: number; compressor_frequency_hz?: number; diagnostic_code?: string;
  filter_dirty?: boolean; holiday_mode?: boolean; adapter_led?: boolean; advanced_mode?: string; firmware_version?: string;
  reported_model?: string; today_runtime_minutes?: number; wifi_signal_dbm?: number;
  energy_today_kwh?: number; energy_yesterday_kwh?: number; energy_last_7_days_kwh?: number;
};
export type DaikinAdapter = {
  listNetworks(): KasaNetwork[];
  discover(networkIds?: readonly string[], signal?: AbortSignal): Promise<DaikinEndpoint[]>;
  read(address: string, expectedKey?: string, signal?: AbortSignal): Promise<DaikinEndpoint & DaikinReading>;
};
export class DaikinNetworkSelection extends Error {}
export class DaikinReadFailure extends Error {
  constructor(readonly stage: 'identity' | 'sensor' | 'control' | 'mismatch') {
    super(stage === 'mismatch' ? 'Daikin adapter identity changed' :
      `Could not verify Daikin ${stage === 'control' ? 'control status' : stage} response`);
  }
}

const basicPath = "/common/basic_info";
const sensorPath = "/aircon/get_sensor_info";
const controlPath = "/aircon/get_control_info";
const modelPath = "/aircon/get_model_info";
const weeklyPath = "/aircon/get_week_power";
const maxBody = 8 * 1024;
const maxDiscoveryPackets = 256;
const maxDiscoveryCandidates = 64;
const discoveryProbe = Buffer.from("DAIKIN_UDP/common/basic_info", "ascii");
const modes = new Map([
  ["0", "auto"], ["1", "auto"], ["2", "dry"], ["3", "cool"], ["4", "heat"], ["6", "fan"], ["7", "auto"], ["10", "off"],
]);
const advancedModes = new Map([
  ["", "off"], ["2", "powerful"], ["12", "econo"], ["13", "streamer"], ["2/13", "powerful-streamer"], ["12/13", "econo-streamer"],
]);
const swingModes = ["off", "vertical", "horizontal", "both"] as const;
const utf8 = new TextDecoder("utf-8", { fatal: true });
type Fields = Map<string, string>;
type ReadPath = typeof basicPath | typeof sensorPath | typeof controlPath | typeof modelPath | typeof weeklyPath;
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

function identify(fields: Fields, address: string) {
  const raw = fields.get("mac");
  if (fields.get("type") !== "aircon" || fields.get("protocol")?.toUpperCase() === "DGC" || fields.get("en_secure") === "1" ||
      !raw || !/^[a-f0-9]{12}$/i.test(raw) || raw === "000000000000" || (parseInt(raw.slice(0, 2), 16) & 1)) throw new Error();
  const mac = raw.toUpperCase();
  // Stable across address/name changes; do not return the hardware address itself.
  const key = createHash("sha256").update(`roost:daikin:${mac}`).digest("hex");
  return { endpoint: { address, key, name: safeName(fields.get("name"), address, mac) }, mac, firmware: fields.get("ver"),
    holiday: flag(fields.get("en_hol")), led: flag(fields.get("led")), radio: fields.get("radio1"), error: fields.get("err") };
}

function temperature(value: string | undefined): number | null {
  if (value === undefined || ["", "-", "--", "M"].includes(value)) return null;
  const number = Number(value);
  if (!/^-?\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(number)) throw new Error();
  return number;
}

function optionalNumber(value: string | undefined, min: number, max: number) {
  if (!/^\d{1,3}(?:\.\d{1,3})?$/.test(value ?? "")) return;
  const number = Number(value);
  if (number >= min && number <= max) return number;
}

const flag = (value: string | undefined) => value === "1" ? true : value === "0" ? false : undefined;
const diagnostic = (value: string | undefined) => value && /^(?:\d{1,4}|[A-Z]\d)$/.test(value) ? value : undefined;

function fanSetting(value: string | undefined) {
  if (value === "A") return "auto" as const;
  if (value === "B") return "quiet" as const;
  if (/^[3-7]$/.test(value ?? "")) return Number(value) - 2;
}

function swingMode(fields: Fields) {
  const vertical = fields.get("f_dir_ud"), horizontal = fields.get("f_dir_lr");
  if ((vertical === "S" || vertical === "0") && (horizontal === "S" || horizontal === "0")) {
    return swingModes[Number(vertical === "S") + 2 * Number(horizontal === "S")];
  }
  const combined = fields.get("f_dir");
  return /^[0-3]$/.test(combined ?? "") ? swingModes[Number(combined)] : undefined;
}

function weeklyEnergy(raw: string | undefined) {
  if (!raw || !/^\d{1,8}(?:\/\d{1,8}){6}$/.test(raw)) return {};
  // Legacy weekly counters are watt-hours, oldest day first. Unsupported meters may report all zeros.
  const days = raw.split("/").map(Number);
  const total = days.reduce((sum, day) => sum + day, 0);
  if (total === 0) return {};
  return { energy_today_kwh: days[6] / 1000, energy_yesterday_kwh: days[5] / 1000, energy_last_7_days_kwh: total / 1000 };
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

    async function query<T>(path: ReadPath, stage: 'identity' | 'sensor' | 'control', parse: (fields: Fields) => T): Promise<T> {
      if (signal?.aborted) throw canceled();
      try { return parse(await getFields(request, address, path, io.httpDeadlineMs ?? 1500, signal)); }
      catch {
        if (signal?.aborted) throw canceled();
        throw new DaikinReadFailure(stage);
      }
    }

    const identity = () => query(basicPath, "identity", fields => identify(fields, address));
    async function optional(path: typeof modelPath | typeof weeklyPath) {
      if (signal?.aborted) throw canceled();
      try { return await getFields(request, address, path, Math.min(io.httpDeadlineMs ?? 600, 600), signal); }
      catch { if (signal?.aborted) throw canceled(); }
    }
    const before = await identity();
    if (expectedKey !== undefined && expectedKey !== before.endpoint.key) throw new DaikinReadFailure('mismatch');
    const { fields: sensor, ...climate } = await query(sensorPath, "sensor", fields => ({ fields,
      temperature_c: temperature(fields.get("htemp")), outdoor_temperature_c: temperature(fields.get("otemp")),
    }));
    const humidity = optionalNumber(sensor.get("hhum"), 0, 100);
    const frequency = optionalNumber(sensor.get("cmpfreq"), 0, 300);
    const status = await query(controlPath, "control", fields => {
      const power = fields.get("pow");
      if (power !== "0" && power !== "1") throw new Error();
      const fan = fanSetting(fields.get("f_rate"));
      const swing = swingMode(fields);
      const humidity = optionalNumber(fields.get("shum"), 1, 100); // 0 is not a humidity target.
      const advanced = advancedModes.get(fields.get("adv") ?? "-");
      return { fields, reading: {
        setpoint_c: temperature(fields.get("stemp")),
        power_on: power === "1",
        reported_mode: modes.get(fields.get("mode") ?? "") ?? null,
        ...(fan !== undefined && { fan_setting: fan }),
        ...(swing !== undefined && { swing_mode: swing }),
        ...(humidity !== undefined && { target_humidity_percent: humidity }),
        ...(advanced !== undefined && { advanced_mode: advanced }),
      } };
    });
    const model = await optional(modelPath);
    const rawModel = model?.get("model");
    const normalizedModel = rawModel?.replace(/-/g, "").toUpperCase() ?? "";
    const reportedModel = rawModel && /[a-z]/i.test(rawModel) && /^[a-z0-9][a-z0-9-]{1,23}$/i.test(rawModel) &&
      !/^[a-f0-9]{12}$/i.test(normalizedModel) && !normalizedModel.includes(before.mac) ? rawModel : undefined;
    const filter = (model?.get("en_filter_sign") ?? status.fields.get("en_filter_sign") ?? sensor.get("en_filter_sign")) === "1"
      ? flag(status.fields.get("filter_sign_info") ?? sensor.get("filter_sign_info")) : undefined;
    const weekly = await optional(weeklyPath);
    const runtime = weekly?.get("today_runtime");
    const after = await identity();
    if (before.endpoint.key !== after.endpoint.key || before.firmware !== after.firmware) throw new DaikinReadFailure('mismatch');
    const error = diagnostic(sensor.get("err")) ?? diagnostic(after.error);
    const signalDbm = /^-\d{1,3}$/.test(after.radio ?? "") ? Number(after.radio) : undefined;
    return { ...after.endpoint, ...climate, ...status.reading,
      ...(humidity !== undefined && { humidity_percent: humidity }),
      ...(frequency !== undefined && { compressor_frequency_hz: frequency }),
      ...(filter !== undefined && { filter_dirty: filter }),
      ...weeklyEnergy(weekly?.get("datas")),
      ...(error !== undefined && { diagnostic_code: error }),
      ...(reportedModel !== undefined && { reported_model: reportedModel }),
      ...(runtime && /^\d{1,4}$/.test(runtime) && Number(runtime) <= 1_500 && { today_runtime_minutes: Number(runtime) }),
      ...(signalDbm !== undefined && signalDbm >= -127 && signalDbm < 0 && { wifi_signal_dbm: signalDbm }),
      ...(after.holiday !== undefined && { holiday_mode: after.holiday }),
      ...(after.led !== undefined && { adapter_led: after.led }),
      ...(after.firmware && !isIPv4(after.firmware) && /^\d{1,4}(?:[_.]\d{1,4}){1,4}$/.test(after.firmware) && { firmware_version: after.firmware }),
    };
  }

  return {
    listNetworks, discover, read,
  };
}
