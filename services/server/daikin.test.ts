import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import type { Socket } from "node:dgram";
import { EventEmitter, once } from "node:events";
import { createServer, get } from "node:http";
import type { IncomingMessage, RequestOptions, ServerResponse } from "node:http";
import type { NetworkInterfaceInfo } from "node:os";
import test from "node:test";
import type { TestContext } from "node:test";
import { createDaikinAdapter, DaikinNetworkSelection } from "./daikin.js";
import { createKasaAdapter } from "./kasa.js";

const address = "192.168.45.40";
const basic = "/common/basic_info";
const sensor = "/aircon/get_sensor_info";
const control = "/aircon/get_control_info";
const model = "/aircon/get_model_info";
const week = "/aircon/get_week_power";
const readPaths = [basic, sensor, control, model, week, basic];
const identity = "ret=OK,type=aircon,mac=02123456789a,ver=3_6_3,name=Upstairs%20%26%20Attic,pw=fixture-secret";
const replies = new Map([
  [basic, identity], [sensor, "ret=OK,htemp=21.5,otemp=-3.0,hhum=-"],
  [control, "ret=OK,pow=1,mode=4,stemp=23.5"],
]);

async function httpFixture(t: TestContext, reply = (path: string, _n: number): string | ((res: ServerResponse) => void) | undefined => replies.get(path)) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const value = reply(req.url!, requests.length);
    if (typeof value === "string") res.end(value);
    else if (value) value(res);
    else res.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const listener = server.address();
  assert.ok(listener && typeof listener !== "string");
  const request = (url: URL, options: RequestOptions, callback: (res: IncomingMessage) => void) => {
    assert.equal(url.origin, `http://${address}`);
    assert.equal(url.search, "");
    assert.equal(options.agent, false);
    return get(new URL(url.pathname, `http://127.0.0.1:${listener.port}`), options, callback);
  };
  return { requests, request };
}

test("returns only the safe endpoint and reading from fixed GETs", async t => {
  const { requests, request } = await httpFixture(t, path => path === basic ? `${identity},en_hol=0,led=1,radio1=-49,ssid1=private-network`
    : path === sensor ? "ret=OK,htemp=21.5,otemp=-3.0,hhum=45,err=0,cmpfreq=40,en_filter_sign=1,filter_sign_info=1"
    : path === control ? "ret=OK,pow=1,mode=4,stemp=23.5,f_rate=5,f_dir=3,adv=2/13,shum=55"
    : path === model ? "ret=OK,model=0B66" : path === week ? "ret=OK,today_runtime=24,datas=0/0/0/0/500/1000/2400" : undefined);
  const adapter = createDaikinAdapter({ request });
  const reading = await adapter.read(address);
  assert.equal(typeof reading.key, "string");
  assert.ok(reading.key.length > 0 && !reading.key.toLowerCase().includes("02123456789a"));
  assert.deepEqual(reading, {
    address, key: reading.key, name: "Upstairs & Attic", temperature_c: 21.5, outdoor_temperature_c: -3,
    setpoint_c: 23.5, power_on: true, reported_mode: "heat",
    fan_setting: 3, swing_mode: "both", humidity_percent: 45, target_humidity_percent: 55,
    compressor_frequency_hz: 40, diagnostic_code: "0", filter_dirty: true,
    holiday_mode: false, adapter_led: true, advanced_mode: "powerful-streamer", firmware_version: "3_6_3",
    wifi_signal_dbm: -49, reported_model: "0B66", today_runtime_minutes: 24,
    energy_today_kwh: 2.4, energy_yesterday_kwh: 1, energy_last_7_days_kwh: 3.9,
  });
  assert.deepEqual(requests, readPaths.map(path => `GET ${path}`));
});

test("handles split swing, explicit off, and unavailable optional Daikin values", async t => {
  const fixture = await httpFixture(t, path => path === control
    ? "ret=OK,pow=0,mode=3,stemp=22,f_dir_ud=S,f_dir_lr=0,f_rate=B,shum=0,adv="
    : path === sensor ? "ret=OK,htemp=21,otemp=-,hhum=101,cmpfreq=999,err=not-a-code" : replies.get(path));
  const reading = await createDaikinAdapter({ request: fixture.request }).read(address);
  assert.equal(reading.power_on, false);
  assert.equal(Reflect.get(reading, "swing_mode"), "vertical");
  assert.equal(Reflect.get(reading, "fan_setting"), "quiet");
  assert.equal(Reflect.get(reading, "advanced_mode"), "off");
  for (const name of ["humidity_percent", "target_humidity_percent", "compressor_frequency_hz", "diagnostic_code"]) {
    assert.equal(Object.hasOwn(reading, name), false, name);
  }
});

test("does not interpret blank, zero-filled or malformed Daikin energy counters as metering", async t => {
  for (const datas of ["", "0/0/0/0/0/0/0", "0/0/0/-1/0/42/0", "1000/2000"]) {
    const fixture = await httpFixture(t, path => path === week ? `ret=OK,today_runtime=0,datas=${datas}` : replies.get(path));
    const reading = await createDaikinAdapter(fixture).read(address);
    assert.equal(reading.today_runtime_minutes, 0);
    assert.equal(Object.keys(reading).some(key => key.startsWith("energy_")), false);
  }
});

test("reads the filter warning across model and control info without exposing an identifier in the model", async t => {
  const fixture = await httpFixture(t, path => path === model ? "ret=OK,model=Unit-02-12-34-56-78-9a,en_filter_sign=1"
    : path === control ? `${replies.get(control)},filter_sign_info=1` : replies.get(path));
  const reading = await createDaikinAdapter(fixture).read(address);
  assert.equal(reading.filter_dirty, true);
  assert.equal(Object.hasOwn(reading, "reported_model"), false);
});

function nic(address: string, netmask: string, internal = false): NetworkInterfaceInfo {
  return { address, netmask, family: "IPv4", internal, mac: "02:00:00:00:00:01", cidr: null };
}

const inventory = () => ({
  Ethernet: [nic("192.168.45.12", "255.255.255.192"), nic("192.168.45.3", "255.255.255.192")],
  WiFi: [nic("192.168.69.3", "255.255.252.0")],
  Loopback: [nic("127.0.0.1", "255.0.0.0", true)],
  Public: [nic("203.0.113.2", "255.255.255.0")],
});

type Packet = [address: string, payload: string, family?: string, port?: number];

// Use real loopback UDP; only the address/port mapping and peer metadata are synthetic.
async function udpFixture(t: TestContext, replies: Packet[]) {
  const device = createSocket("udp4");
  device.bind(0, "127.0.0.1");
  await once(device, "listening");
  const sockets: Socket[] = [];
  const bindings: [number, string][] = [];
  const sends: [number, string][] = [];
  const wire: string[] = [];
  let closed = 0;
  t.after(() => {
    for (const socket of [device, ...sockets]) try { socket.close(); } catch { /* already closed */ }
  });
  const devicePort = device.address().port;
  device.on("message", (message, peer) => {
    wire.push(message.toString("ascii"));
    for (const packet of replies) device.send(JSON.stringify(packet), peer.port, peer.address);
  });
  const createUdpSocket = () => {
    const socket = createSocket("udp4");
    const transport = new EventEmitter();
    sockets.push(socket);
    socket.on("listening", () => transport.emit("listening"));
    socket.on("error", error => transport.emit("error", error));
    socket.on("close", () => { closed++; transport.emit("close"); });
    socket.on("message", message => {
      const [address, payload, family = "IPv4", port = 1256]: Packet = JSON.parse(message.toString());
      transport.emit("message", Buffer.from(payload), { address, family, port });
    });
    return Object.assign(transport, {
      bind(port: number, address: string) { bindings.push([port, address]); socket.bind(0, "127.0.0.1"); },
      setBroadcast(enabled: boolean) { socket.setBroadcast(enabled); },
      send(message: Buffer, port: number, address: string, callback: (error: Error | null) => void) {
        sends.push([port, address]); socket.send(message, devicePort, "127.0.0.1", callback);
      },
      close(callback?: () => void) { socket.close(callback); },
    }) as unknown as Socket;
  };
  return { createUdpSocket, bindings, sends, wire, closed: () => closed };
}

test("uses the exact Kasa picker scopes and the read-only UDP discovery wire contract", async t => {
  const other = identity.replace("02123456789a", "02123456789b");
  const udp = await udpFixture(t, [
    ["192.168.69.40", other], ["192.168.45.64", other], ["192.168.45.63", other],
    ["192.168.45.3", other], ["192.168.45.12", other], [address, other, "IPv6"],
    [address, `${other},protocol=DGC`], [address, `${other},en_secure=1`], [address, `${other},type=aircon`],
    [address, `${other},payload=${"x".repeat(8300)}`], [address, identity], [address, identity],
  ]);
  const http = await httpFixture(t);
  const adapter = createDaikinAdapter({ networkInterfaces: inventory, createUdpSocket: udp.createUdpSocket, request: http.request, discoveryMs: 150 });
  const networks = createKasaAdapter({ networkInterfaces: inventory }).listNetworks();
  assert.deepEqual(adapter.listNetworks(), networks);
  const selected = networks[0].id;
  for (const ids of [[], ["192.168.45.63"], [selected, selected]]) {
    await assert.rejects(adapter.discover(ids), DaikinNetworkSelection);
  }
  assert.deepEqual(udp.bindings, []);
  const [endpoint, ...extra] = await adapter.discover([selected]);
  assert.deepEqual(extra, []);
  assert.deepEqual(endpoint, { address, key: endpoint?.key, name: "Upstairs & Attic" });
  assert.deepEqual(http.requests, []);
  assert.deepEqual(udp.bindings, [[30000, "0.0.0.0"]]);
  assert.deepEqual(udp.sends, [[30050, "192.168.45.63"]]);
  assert.deepEqual(udp.wire, ["DAIKIN_UDP/common/basic_info"]);
  assert.equal(udp.closed(), 1);
  assert.equal((await adapter.read(endpoint.address, endpoint.key)).key, endpoint.key);
});

test("probes a /22 broadcast and suppresses conflicting addresses and identities", async t => {
  const withMac = (suffix: string) => identity.replace("9a", suffix);
  const udp = await udpFixture(t, [
    ["192.168.69.40", identity], ["192.168.69.41", identity],
    ["192.168.69.42", withMac("9b")], ["192.168.69.42", withMac("9c")],
    ["192.168.70.43", withMac("9d"), "IPv4", 1309],
    ["192.168.71.44", withMac("9e"), "IPv4", 1256],
    ["192.168.72.45", withMac("9f")],
  ]);
  const adapter = createDaikinAdapter({ ...udp, networkInterfaces: inventory, discoveryMs: 200 });
  const endpoints = await adapter.discover();
  assert.deepEqual(endpoints.map(endpoint => endpoint.address).sort(), ["192.168.70.43", "192.168.71.44"]);
  assert.deepEqual(udp.sends, [[30050, "192.168.45.63"], [30050, "192.168.71.255"]]);
  assert.equal(udp.closed(), 1);
});

test("a canceled discovery closes its socket before its replacement binds", async t => {
  const udp = await udpFixture(t, []);
  const adapter = createDaikinAdapter({ ...udp, networkInterfaces: inventory, discoveryMs: 100 });
  const [ethernet, wifi] = adapter.listNetworks();
  const abort = new AbortController();
  await assert.rejects(adapter.discover([ethernet.id], AbortSignal.abort()), { name: "AbortError" });
  assert.deepEqual(udp.bindings, []);
  const first = assert.rejects(adapter.discover([ethernet.id], abort.signal), { name: "AbortError" });
  await assert.rejects(adapter.discover([wifi.id]), /already in progress/);
  abort.abort();
  const replacement = adapter.discover([wifi.id]);
  await first;
  assert.deepEqual(await replacement, []);
  assert.equal(udp.bindings.length, 2);
  assert.equal(udp.closed(), 2);
  assert.deepEqual(udp.sends.at(-1), [30050, "192.168.71.255"]);
});

test("discovery aborts on packet or candidate overflow and closes the listener", async () => {
  for (const flood of ["candidate", "datagram"]) {
    let closed = 0;
    const events = new EventEmitter();
    const socket = Object.assign(events, {
      bind: () => queueMicrotask(() => events.emit("listening")),
      setBroadcast() {},
      send(_message: Buffer, _port: number, _destination: string, callback: (error: Error | null) => void) {
        callback(null);
        const count = flood === "candidate" ? 65 : 257;
        for (let i = 0; i < count; i++) {
          const mac = `02123456${i.toString(16).padStart(4, "0")}`;
          const body = flood === "candidate" ? identity.replace("02123456789a", mac) : "invalid";
          events.emit("message", Buffer.from(body), { address: "192.168.69.40", family: "IPv4", port: 1309 });
        }
      },
      close(callback: () => void) { closed++; queueMicrotask(callback); },
    }) as unknown as Socket;
    const adapter = createDaikinAdapter({ createUdpSocket: () => socket, networkInterfaces: inventory });
    await assert.rejects(adapter.discover([adapter.listNetworks()[1].id]), { message: `Daikin discovery ${flood} limit exceeded` });
    assert.equal(closed, 1);
  }
});

test("rejects unexpected identity up front and changed hardware or firmware after the readings", async t => {
  const first = await httpFixture(t);
  await assert.rejects(createDaikinAdapter(first).read(address, "fixture-expected-key"), /identity changed/);
  assert.deepEqual(first.requests, [`GET ${basic}`]);
  for (const after of [identity.replace("9a", "9b"), identity.replace("3_6_3", "3_6_4")]) {
    const fixture = await httpFixture(t, (path, n) => path === basic && n > 1 ? after : replies.get(path));
    await assert.rejects(createDaikinAdapter(fixture).read(address), /identity changed/);
    assert.deepEqual(fixture.requests, readPaths.map(path => `GET ${path}`));
  }
});

test("keeps missing telemetry unknown and does not expose unsafe advertised names", async t => {
  for (const name of ["%FF", "%0AInjected", "%3Ctag%3E", "%E2%80%AEtext", "Device%20at%20192.168.45.40", "Daikin%2002%3A12%3A34%3A56%3A78%3A9a"]) {
    const fixture = await httpFixture(t, path => ({
      [basic]: identity.replace("Upstairs%20%26%20Attic", name),
      [sensor]: "ret=OK,htemp=-,otemp=--", [control]: "ret=OK,pow=0,mode=99,stemp=M",
    })[path]);
    const reading = await createDaikinAdapter(fixture).read(address);
    assert.deepEqual(reading, {
      address, key: reading.key, name: "Daikin air conditioner", temperature_c: null, outdoor_temperature_c: null,
      setpoint_c: null, power_on: false, reported_mode: null, firmware_version: "3_6_3",
    });
  }
});

test("refuses unsafe destinations, redirects, malformed replies, and oversized HTTP bodies", async t => {
  const noRequest = createDaikinAdapter({ request: () => assert.fail("unexpected network request") });
  for (const input of ["127.0.0.1", "8.8.8.8", "169.254.169.254", "192.168.45.255", "192.168.45.40:80", "::ffff:192.168.45.40", "localhost"]) {
    await assert.rejects(noRequest.read(input), /private IPv4 unicast/);
  }
  const redirect = await httpFixture(t, () => res => { res.writeHead(302, { Location: sensor }).end(); });
  await assert.rejects(createDaikinAdapter(redirect).read(address), /identity response/);
  assert.deepEqual(redirect.requests, [`GET ${basic}`]);
  for (const value of ["ret=NG", "ret=OK,htemp=21,htemp=19", "ret=OK,htemp=0x11", "ret=OK,payload=" + "x".repeat(8200)]) {
    const fixture = await httpFixture(t, path => path === sensor ? value : replies.get(path)!);
    await assert.rejects(createDaikinAdapter(fixture).read(address), { message: "Could not verify Daikin sensor response" });
    assert.deepEqual(fixture.requests, [`GET ${basic}`, `GET ${sensor}`]);
  }
});

test("a body timeout or caller cancellation closes the HTTP wire without another GET", { timeout: 5000 }, async t => {
  for (const cancel of [false, true]) {
    let started!: () => void;
    let closed!: () => void;
    const startedPromise = new Promise<void>(resolve => { started = resolve; });
    const closedPromise = new Promise<void>(resolve => { closed = resolve; });
    const fixture = await httpFixture(t, path => path !== sensor ? replies.get(path)! : res => {
      res.once("close", closed);
      res.write("ret=OK,htemp=");
      started();
    });
    const abort = new AbortController();
    const adapter = createDaikinAdapter({ ...fixture, httpDeadlineMs: cancel ? 1500 : 300 });
    const result = assert.rejects(adapter.read(address, undefined, abort.signal), cancel ? { name: "AbortError" } : /sensor response/);
    await startedPromise;
    if (cancel) abort.abort("fixture-secret");
    await Promise.all([result, closedPromise]);
    assert.deepEqual(fixture.requests, [`GET ${basic}`, `GET ${sensor}`]);
  }
});
