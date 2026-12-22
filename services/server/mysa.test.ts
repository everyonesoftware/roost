import assert from "node:assert/strict";
import type { Socket } from "node:dgram";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import type { networkInterfaces } from "node:os";
import { test } from "node:test";
import { createMysaTransport } from "./mysa.js";
import { createKasaAdapter } from "./kasa.js";

const dns = createRequire(import.meta.url)("dns-packet");
const service = "_hap._tcp.local";
const source = "192.168.80.2";
const peer = "192.168.80.3";
const otherSource = "10.23.45.2";
const id = "C2:AA:BB:CC:DD:EE";
const port = 51311;
const endpoint = { address: peer, port, id, featureFlags: 0 };
const candidate = { endpoint, name: "Mysa-Fixture", model: "Mysa-1234", availableToPair: true };

function inventory(): ReturnType<typeof networkInterfaces> {
  function entry(address: string) {
    return { address, family: "IPv4" as const, internal: false, netmask: "255.255.255.0", mac: "00:00:00:00:00:00", cidr: `${address}/24` };
  }
  return { Test: [entry(source)], Other: [entry(otherSource)], Public: [entry("8.8.8.8")] };
}

function fixtureRecords({ address = peer, flags = "0", status = "1", accessory = id.toLowerCase(), hapPort = port } = {}) {
  const instance = `Mysa-Fixture.${service}`;
  const host = "fixture.local";
  return [
    { type: "PTR", name: service, data: instance, ttl: 120 },
    { type: "SRV", name: instance, data: { port: hapPort, target: host, priority: 0, weight: 0 }, ttl: 120 },
    { type: "TXT", name: instance.toUpperCase(), data: ["md=Mysa-1234", `id=${accessory}`, "ci=9", `sf=${status}`, `ff=${flags}`], ttl: 120 },
    { type: "A", name: host, data: address, ttl: 120 },
  ];
}

type Report = (reply: (records: ReturnType<typeof fixtureRecords>, options?: { address?: string; port?: number; id?: number; flags?: number; trailer?: boolean; badAddressLength?: boolean }) => void) => void;
function transport(report: (request: { source: string; destination: string; attempt: number }) => Report = () => () => {}) {
  const probes: { source: string; destination: string; attempt: number; id: number }[] = [];
  class FixtureSocket extends EventEmitter {
    source = "";
    attempts = 0;
    closed = false;
    bind(bindPort: number, address: string) {
      assert.equal(bindPort, 0);
      this.source = address;
      queueMicrotask(() => this.emit("listening"));
    }
    setMulticastInterface(address: string) { assert.equal(address, this.source); }
    setMulticastTTL(ttl: number) { assert.equal(ttl, 1); }
    close() { this.closed = true; }
    send(bytes: Buffer, destinationPort: number, destination: string, done: (error?: Error) => void) {
      assert.equal(destinationPort, 5353);
      const query = dns.decode(bytes);
      assert.equal(query.type, "query");
      assert.deepEqual(query.questions, [{ name: service, type: "PTR", class: "IN" }]);
      assert.ok(query.id > 0 && query.id <= 65535);
      const request = { source: this.source, destination, attempt: ++this.attempts, id: query.id as number };
      probes.push(request);
      done();
      report(request)((records, options = {}) => {
        assert.equal(this.closed, false);
        let message = dns.encode({ type: "response", id: options.id ?? query.id, flags: options.flags ?? 0x0400,
          answers: records.slice(0, 1), additionals: records.slice(1) });
        if (options.badAddressLength) message.writeUInt16BE(5, message.length - 6);
        if (options.trailer) message = Buffer.concat([message, Buffer.from([1])]);
        this.emit("message", message, { family: "IPv4", address: options.address ?? peer, port: options.port ?? 5353 });
      });
    }
  }
  const adapter = createMysaTransport({ inventory, openUdp: () => new FixtureSocket() as unknown as Socket,
    retryMs: 4, windowMs: 30, workerMs: 250 });
  return { adapter, probes };
}

test("Mysa multicast uses Kasa scope IDs, retries, and combines only peer-bound records", async () => {
  const { adapter, probes } = transport(({ attempt }) => reply => {
    const records = fixtureRecords();
    if (attempt === 1) {
      reply(records.slice(0, 1));
      reply(records.slice(1), { address: "192.168.80.4" });
      reply(fixtureRecords({ address: "192.168.80.0" }), { address: "192.168.80.0" });
      reply(fixtureRecords({ address: "192.168.81.3" }), { address: "192.168.81.3" });
    } else {
      reply(records.slice(1));
      reply(records);
    }
  });
  const networks = createKasaAdapter({ networkInterfaces: inventory }).listNetworks();
  const selected = networks.find(network => network.name === "Test")!;
  assert.deepEqual(await adapter.discover([selected.id]), [candidate]);
  assert.deepEqual(probes.map(({ source, destination }) => [source, destination]), Array(2).fill([source, "224.0.0.251"]));
  assert.notEqual(probes[0].id, probes[1].id);
  await assert.rejects(adapter.discover([selected.id, selected.id]), /networks/);
  await assert.rejects(adapter.discover(["unknown"]), /networks/);
});

test("Mysa rejects wrong transaction, source port, DNS framing, and mismatched SRV address", async () => {
  const { adapter, probes } = transport(() => reply => {
    reply(fixtureRecords(), { id: 0 });
    reply(fixtureRecords(), { port: 5354 });
    reply(fixtureRecords(), { flags: 0x0600 });
    reply(fixtureRecords(), { trailer: true });
    reply(fixtureRecords(), { badAddressLength: true });
    reply(fixtureRecords({ address: "192.168.80.4" }));
  });
  assert.deepEqual(await adapter.discover(), []);
  assert.deepEqual(new Set(probes.map(probe => probe.source)), new Set([otherSource, source]));
});

test("Mysa rejects ambiguities rather than selecting one endpoint or TXT revision", async () => {
  const { adapter } = transport(({ source: bound }) => reply => {
    if (bound !== source) return;
    reply(fixtureRecords());
    reply(fixtureRecords({ flags: "1" }));
  });
  assert.deepEqual(await adapter.discover(), []);
});

test("Mysa verify confirms exact advertised identity, port, flags and pair availability", async () => {
  for (const [change, expected] of [
    [{}, candidate], [{ accessory: "C2:AA:BB:CC:DD:FF" }, undefined],
    [{ hapPort: port + 1 }, undefined], [{ flags: "1" }, undefined], [{ status: "0" }, undefined],
    [{ flags: "" }, undefined], [{ status: "256" }, undefined],
  ] as const) {
    const { adapter, probes } = transport(() => reply => reply(fixtureRecords(change)));
    assert.deepEqual(await adapter.verify(candidate), expected);
    assert.ok(probes.length > 0);
    assert.ok(probes.every(probe => probe.source === source && [peer, "224.0.0.251"].includes(probe.destination)));
  }
});

test("Mysa recheck rejects a changed raw status even when the pairing bit is unchanged", async () => {
  let status = "1";
  const { adapter } = transport(() => reply => reply(fixtureRecords({ status })));
  const [found] = await adapter.discover();
  assert.deepEqual(found, candidate);
  status = "3";
  assert.equal(await adapter.verify(found), undefined);
});

test("Mysa operations reject invalid or mismatched identities without contacting the LAN", async () => {
  const { adapter, probes } = transport();
  await assert.rejects(adapter.pair({ ...endpoint, address: "8.8.8.8" }, "123-45-678"), /local|private/);
  await assert.rejects(adapter.pair({ ...endpoint, address: "192.168.80.0" }, "123-45-678"), /local|private/);
  await assert.rejects(adapter.read(endpoint, { AccessoryPairingID: "bad" }), /pairing/i);
  await assert.rejects(adapter.unpair(endpoint, { AccessoryPairingID: "bad" }), /pairing/i);
  assert.equal(probes.length, 0);
});
