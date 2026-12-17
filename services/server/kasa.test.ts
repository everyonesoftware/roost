import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { createConnection, createServer, Socket } from "node:net";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createKasaAdapter, isKasaAddress } from "./kasa.js";

const address = "192.168.73.24";
const key = "legacy-DeviceId:af01";
const get = "0000001dd0f281f88bff9af7d5ef94b6d1b4c09fec95e68fe187e8caf08bf68bf6";
const turnOn = "0000002ad0f281f88bff9af7d5ef94b6c5a0d48bf99cf091e8b7c4b0d1a5c0e2d8a381f286e793f6d4eedfa2dfa2";
const turnOff = "0000002ad0f281f88bff9af7d5ef94b6c5a0d48bf99cf091e8b7c4b0d1a5c0e2d8a381f286e793f6d4eedea3dea3";
const info = { deviceId: key, alias: "Desk é", model: "HS103(US)", mic_type: "IOT.SMARTPLUGSWITCH", relay_state: 0, err_code: 0 };
const candidate = { key, address, name: "Desk é", model: "HS103(US)", kind: "switch", on: false };

function response(overrides: Record<string, unknown> = {}) {
  return { system: { get_sysinfo: { ...info, ...overrides } } };
}

// Independent fixture encoder: each wire byte is XOR of the complete cleartext prefix and seed.
function payload(body: unknown): Buffer {
  return encodedBytes(Buffer.from(JSON.stringify(body)));
}

function encodedBytes(clear: Buffer): Buffer {
  return Buffer.from(clear.map((_, index) => clear.subarray(0, index + 1).reduce((xor, byte) => xor ^ byte, 171)));
}

function frame(body: unknown): Buffer {
  return framed(payload(body));
}

function framed(wire: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(wire.length);
  return Buffer.concat([header, wire]);
}

async function tcpFixture(context: TestContext, replies: ((socket: Socket) => void)[]) {
  const packets: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let request = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      request = Buffer.concat([request, chunk]);
      while (request.length >= 4 && request.length >= 4 + request.readUInt32BE()) {
        const bytes = 4 + request.readUInt32BE();
        const reply = replies[packets.length];
        packets.push(request.subarray(0, bytes).toString("hex"));
        request = request.subarray(bytes);
        reply?.(socket);
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  });
  const endpoint = server.address();
  assert(endpoint && typeof endpoint !== "string");
  const contacts: [string, number][] = [];
  const adapter = createKasaAdapter({
    connectTcp: (host, port) => {
      contacts.push([host, port]);
      return createConnection(endpoint.port, "127.0.0.1");
    },
  });
  return { adapter, packets, contacts };
}

test("read sends the exact legacy frame and accepts a split header and UTF-8 body", async (context) => {
  const reply = frame(response());
  const { adapter, packets, contacts } = await tcpFixture(context, [
    (socket) => {
      socket.setNoDelay(true);
      socket.write(reply.subarray(0, 2));
      setTimeout(() => {
        socket.write(reply.subarray(2, 25));
        setTimeout(() => socket.end(reply.subarray(25)), 15);
      }, 15);
    },
  ]);
  assert.deepEqual(await adapter.read(address), candidate);
  assert.deepEqual(contacts, [[address, 9999]]);
  assert.deepEqual(packets, [get]);
});

const ack = (code = 0) => frame({ system: { set_relay_state: { err_code: code } } });

test("EP40 lists separate outlets and scopes a write to the selected child", async (context) => {
  const children = [{id:key+"00", alias:"Patio",state:0},{id:key+"01",alias:"Garden",state:0}];
  const strip = (items = children, deviceId = key) => frame(response({deviceId,model:"EP40(US)",relay_state:undefined,child_num:2,children:items}));
  const {adapter, packets, contacts} = await tcpFixture(context, [
    socket => socket.end(strip()),
    socket => socket.write(strip([...children].reverse())),
    socket => socket.write(ack()),
    socket => socket.end(strip([{...children[0],state:1},children[1]])),
    socket => socket.end(strip([children[0],{...children[1],id:"replacement"}])),
  ]);
  const found = await adapter.discover(address);
  assert.deepEqual(found.map(({name,on})=>[name,on]),[["Patio",false],["Garden",false]]);
  assert.notEqual(found[0].key,found[1].key);
  assert.equal((await adapter.power(address,found[0].key,true)).on,true);
  await assert.rejects(adapter.power(address,found[1].key,true));
  const command = frame({context:{child_ids:[children[0].id]},system:{set_relay_state:{state:1}}}).toString("hex");
  assert.deepEqual(packets,[get,get,command,get,get]);
  assert.equal(contacts.length,3);
});

test("power verifies live identity, changes state, and confirms the live readback", async (context) => {
  const { adapter, packets, contacts } = await tcpFixture(context, [
    (socket) => socket.write(frame(response({ alias: "Renamed" }))),
    (socket) => socket.write(ack()),
    (socket) => socket.end(frame(response({ alias: "Renamed", relay_state: 1 }))),
    (socket) => socket.write(frame(response({ relay_state: 1 }))),
    (socket) => socket.write(ack()),
    (socket) => socket.end(frame(response())),
  ]);
  assert.deepEqual(await adapter.power(address, key, true), { ...candidate, name: "Renamed", on: true });
  assert.deepEqual(await adapter.power(address, key, false), candidate);
  assert.deepEqual(packets, [get, turnOn, get, get, turnOff, get]);
  assert.deepEqual(contacts, [[address, 9999], [address, 9999]]);
});

test("a closed identity-check stream cannot cause a power write on a new stream", async (context) => {
  const { adapter, packets, contacts } = await tcpFixture(context, [
    (socket) => socket.end(frame(response())),
    (socket) => socket.end(ack()),
    (socket) => socket.end(frame(response({ relay_state: 1 }))),
  ]);
  await assert.rejects(adapter.power(address, key, true), /closed|incomplete/i);
  assert.deepEqual(contacts, [[address, 9999]]);
  assert.deepEqual(packets, [get]);
});

test("power sends no write to a changed identity even when the name matches", async (context) => {
  const { adapter, packets } = await tcpFixture(context, [(socket) => socket.end(frame(response({ deviceId: "different" })))]);
  await assert.rejects(adapter.power(address, key, true), /identity/i);
  assert.deepEqual(packets, [get]);
});

test("power does not confirm a failed device acknowledgement", async (context) => {
  const { adapter, packets } = await tcpFixture(context, [
    (socket) => socket.write(frame(response())),
    (socket) => socket.end(ack(-1)),
  ]);
  await assert.rejects(adapter.power(address, key, true), /rejected/i);
  assert.deepEqual(packets, [get, turnOn]);
});

test("power does not confirm an unchanged relay or a replacement device", async (context) => {
  const { adapter, packets } = await tcpFixture(context, [
    (socket) => socket.write(frame(response())),
    (socket) => socket.write(ack()),
    (socket) => socket.end(frame(response())),
    (socket) => socket.write(frame(response())),
    (socket) => socket.write(ack()),
    (socket) => socket.end(frame(response({ deviceId: "different", relay_state: 1 }))),
  ]);
  await assert.rejects(adapter.power(address, key, true), /state/i);
  await assert.rejects(adapter.power(address, key, true), /identity/i);
  assert.deepEqual(packets, [get, turnOn, get, get, turnOn, get]);
});

test("private explicit discovery probes only its configured address", async (context) => {
  const { adapter, packets, contacts } = await tcpFixture(context, [(socket) => socket.end(frame(response()))]);
  assert.deepEqual(await adapter.discover(address), [candidate]);
  assert.deepEqual(contacts, [[address, 9999]]);
  assert.deepEqual(packets, [get]);
});

test("invalid destinations or power parameters are rejected without socket I/O", async () => {
  let contacts = 0;
  const adapter = createKasaAdapter({ connectTcp: () => { contacts++; throw new Error("unexpected contact"); } });
  for (const host of ["127.0.0.1", "8.8.8.8", "100.64.0.1", "169.254.1.1", "0.0.0.0", "192.168.1.0", "192.168.1.255", "255.255.255.255", "::ffff:192.168.1.2", "192.168.1.02", "192.168.1.2:9999", "172.32.0.1", "localhost", " 192.168.1.2"]) {
    assert.equal(isKasaAddress(host), false, host);
    await assert.rejects(adapter.read(host), /private IPv4/i);
    await assert.rejects(adapter.discover(host), /private IPv4/i);
    await assert.rejects(adapter.power(host, key, true), /private IPv4/i);
  }
  for (const host of [address, "10.73.24.1", "172.16.73.24", "172.31.73.24"]) assert.equal(isKasaAddress(host), true, host);
  for (const invalid of [null, undefined, 1234, [address]]) assert.equal(isKasaAddress(invalid), false);
  await assert.rejects(adapter.power(address, "a".repeat(129), true), /identity/i);
  await assert.rejects(adapter.power(address, key, 1 as unknown as boolean), /state/i);
  assert.equal(contacts, 0);
});

function udpFixture(context: TestContext, emit: (reply: (host: string, body: Buffer, sourcePort?: number) => void) => void) {
  const socket = createSocket("udp4");
  const bind = socket.bind.bind(socket);
  context.mock.method(socket, "bind", () => bind(0, "127.0.0.1"));
  const sends = context.mock.method(socket, "send", (_packet: Buffer, _port: number, _host: string, callback: (err: null) => void) => {
    callback(null);
    emit((host, body, sourcePort = 9999) => socket.emit("message", body, { address: host, family: "IPv4", port: sourcePort, size: body.length }));
  });
  const closed = once(socket, "close");
  const adapter = createKasaAdapter({
    createUdpSocket: () => socket,
    connectTcp: () => { throw new Error("unexpected TCP connection during broadcast"); },
  });
  return { adapter, sends, closed };
}

test("broadcast transmits one unframed UDP probe and accepts only unique, private legacy responders", async (context) => {
  const answer = payload(response({ ip: "8.8.8.8" }));
  const { adapter, sends, closed } = udpFixture(context, (reply) => {
    reply("8.8.8.8", answer);
    reply("127.0.0.1", answer);
    reply("192.168.73.255", answer);
    reply("192.168.73.33", Buffer.alloc(16 * 1024 + 1));
    reply("192.168.73.34", Buffer.from("not JSON"));
    reply("192.168.73.35", payload(response({ mic_type: "IOT.SMARTBULB", deviceId: "bulb" })));
    reply("192.168.73.36", payload(response({ child_num: 2, deviceId: "strip" })));
    reply(address, answer, 10500);
    reply(address, answer);
    reply("192.168.73.37", payload(response({ deviceId: "conflicting-key" })));
    reply("192.168.73.38", payload(response({ deviceId: "conflicting-key" })));
    reply("192.168.73.39", payload(response({ deviceId: "conflicting-host-one" })));
    reply("192.168.73.39", payload(response({ deviceId: "conflicting-host-two" })));
  });
  assert.deepEqual(await Promise.all([adapter.discover(), adapter.discover()]), [[candidate], [candidate]]);
  assert.equal(sends.mock.callCount(), 1);
  const [wire, port, target] = sends.mock.calls[0].arguments;
  assert.equal(wire.toString("hex"), get.slice(8));
  assert.equal(port, 9999);
  assert.equal(target, "255.255.255.255");
  await closed;
});

test("discovery rejects a scan that exceeds its candidate or datagram budget", async (context) => {
  const manyDevices = udpFixture(context, (reply) => {
    for (let i = 1; i <= 65; i++) reply(`10.201.200.${i}`, payload(response({ deviceId: `device-${i}` })));
  });
  await assert.rejects(manyDevices.adapter.discover(), /limit/i);
  await manyDevices.closed;
  const manyPackets = udpFixture(context, (reply) => {
    for (let i = 0; i < 257; i++) reply(address, Buffer.alloc(0));
  });
  await assert.rejects(manyPackets.adapter.discover(), /limit/i);
  await manyPackets.closed;
});

test("TCP read rejects zero, oversized, incomplete, and overlong frames", async (context) => {
  const { adapter } = await tcpFixture(context, [
    (socket) => socket.end(Buffer.from("00000000", "hex")),
    (socket) => socket.end(Buffer.from("ffffffff", "hex")),
    (socket) => socket.end(frame(response()).subarray(0, 20)),
    (socket) => socket.end(Buffer.concat([frame(response()), Buffer.from([0])])),
  ]);
  await assert.rejects(adapter.read(address), /frame length/i);
  await assert.rejects(adapter.read(address), /frame length/i);
  await assert.rejects(adapter.read(address), /incomplete/i);
  await assert.rejects(adapter.read(address), /unexpected data/i);
});

test("a peer that trickles data cannot extend the TCP deadline", async (context) => {
  const reply = frame(response());
  const { adapter, packets } = await tcpFixture(context, [(socket) => {
    let index = 0;
    const timer = setInterval(() => socket.write(reply.subarray(index, ++index)), 100);
    socket.once("close", () => clearInterval(timer));
  }]);
  await assert.rejects(adapter.read(address), /timed out/i);
  assert.deepEqual(packets, [get]);
});

test("malformed or ambiguous TCP JSON cannot authorize a write", async (context) => {
  const duplicate = JSON.stringify(response()).replace('"deviceId":', '"device\\u0049d":"pretender","deviceId":');
  const { adapter, packets } = await tcpFixture(context, [
    (socket) => socket.end(framed(encodedBytes(Buffer.from([0xc0, 0xaf])))),
    (socket) => socket.end(framed(encodedBytes(Buffer.from(duplicate)))),
    (socket) => socket.end(frame(response({ deviceId: "x".repeat(129) }))),
    (socket) => socket.end(frame(response({ deviceId: "\ud800" }))),
    (socket) => socket.end(frame(response({ type: "IOT.SMARTBULB" }))),
  ]);
  await assert.rejects(adapter.power(address, key, true), /invalid Kasa JSON/i);
  await assert.rejects(adapter.power(address, key, true), /invalid Kasa JSON/i);
  await assert.rejects(adapter.power(address, key, true), /invalid Kasa switch information/i);
  await assert.rejects(adapter.power(address, key, true), /invalid Kasa switch information/i);
  await assert.rejects(adapter.power(address, key, true), /supported legacy Kasa switch/i);
  assert.deepEqual(packets, [get, get, get, get, get]);
});

test("TCP concurrency is bounded and slots are released after failed connections", async () => {
  const sockets = new Set<Socket>();
  // Hold a connection with no connect/error events until each operation is in flight.
  const adapter = createKasaAdapter({ connectTcp: () => {
    const socket = new Socket();
    sockets.add(socket);
    return socket;
  } });
  const requests = Promise.allSettled(Array.from({ length: 32 }, () => adapter.read(address)));
  try {
    await assert.rejects(adapter.read(address), /concurrent.*limit/i);
    assert.equal(sockets.size, 32);
  } finally {
    for (const socket of sockets) socket.destroy(new Error("fixture"));
    await requests;
  }
  const another = adapter.read(address);
  assert.equal(sockets.size, 33);
  for (const socket of sockets) socket.destroy(new Error("fixture"));
  await assert.rejects(another, /connection failed/i);
});
