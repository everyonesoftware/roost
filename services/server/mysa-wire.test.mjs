import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Accessory, Characteristic, HAPStorage, Service, uuid } from '@homebridge/hap-nodejs';
import dns from 'dns-packet';
const {createMysaTransport} = await import(process.env.ROOST_MYSA_WIRE_MODULE
  ? pathToFileURL(process.env.ROOST_MYSA_WIRE_MODULE).href : '../../dist/mysa.js');

const require = createRequire(import.meta.url);
const advertisers = require('@homebridge/hap-nodejs/dist/lib/Advertiser.js');
const { AccessoryInfo } = require('@homebridge/hap-nodejs/dist/lib/model/AccessoryInfo.js');
const address = '127.0.0.1';
const id = 'C2:AA:BB:CC:DD:EE';
const pin = '135-79-246';
const service = '_hap._tcp.local';

test('pairing trace distinguishes TCP, incomplete HTTP framing, and a worker deadline', {timeout:10_000}, async t => {
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.once('data', () => {
      socket.write('HTTP/1.1 470');
      setImmediate(() => socket.write(' fixture-private-reason\r\nX-Private: fixture-secret\r\n\r\n'));
    });
  });
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  server.listen(0,address);
  await once(server,'listening');
  const adapter = fixtureTransport(server.address().port,3_000);
  const [{endpoint}] = await adapter.discover();
  const trace = [];
  await assert.rejects(adapter.pair(endpoint,pin,() => assert.fail('not confirmed'),event => trace.push(event)),
    {stage:'pair-setup-start',outcome:'timeout'});
  assert.deepEqual(trace.filter(event=>event.startsWith('step=pair-setup-start')), [
    'step=pair-setup-start event=phase',
    'step=pair-setup-start event=method-standard',
    'step=pair-setup-start event=request-start',
    'step=pair-setup-start event=tcp-connect',
    'step=pair-setup-start event=request-written',
    'step=pair-setup-start event=response-bytes',
    'step=pair-setup-start event=http-headers status=470 framing=none',
  ]);
  assert.doesNotMatch(trace.join(' '),/fixture|135-79-246|127\.0\.0\.1/);
});

function fixtureTransport(hapPort, workerMs = 8_000) {
  class DiscoverySocket extends EventEmitter {
    bind() { queueMicrotask(() => this.emit('listening')); }
    setMulticastInterface() {}
    setMulticastTTL() {}
    close() {}
    send(bytes, _port, _destination, sent) {
      sent();
      const instance = `Mysa-Fixture.${service}`;
      const host = 'fixture.local';
      this.emit('message', dns.encode({ type: 'response', id: dns.decode(bytes).id,
        answers: [{ type: 'PTR', name: service, data: instance, ttl: 120 }],
        additionals: [
          { type: 'SRV', name: instance, data: { port: hapPort, target: host }, ttl: 120 },
          { type: 'TXT', name: instance, data: ['md=Mysa-1234', `id=${id}`, 'ci=9', 'sf=1', 'ff=0'], ttl: 120 },
          { type: 'A', name: host, data: address, ttl: 120 },
        ] }), { family: 'IPv4', address, port: 5353 });
    }
  }
  return createMysaTransport({ fixtureLoopback: true, openUdp: () => new DiscoverySocket(),
    inventory: () => ({ fixture: [{ address: '127.0.0.2', family: 'IPv4', internal: true, netmask: '255.255.255.0' }] }),
    retryMs: 4, windowMs: 40, workerMs });
}

const original = advertisers.CiaoAdvertiser;
let storageDir;
before(async () => {
  // Isolate only advertisement; leave Homebridge's HAP server and all wire operations real.
  advertisers.CiaoAdvertiser = class extends EventEmitter {
    static protocolVersionService = original.protocolVersionService;
    initPort() {}
    async startAdvertising() {}
    updateAdvertisement() {}
    async destroy() {}
  };
  storageDir = await mkdtemp(join(tmpdir(), 'roost-mysa-wire-'));
  HAPStorage.setCustomStoragePath(storageDir);
});
after(async () => {
  advertisers.CiaoAdvertiser = original;
  if (storageDir) await rm(storageDir, { recursive: true, force: true });
});

async function publishFixture(t, configure) {
  const accessory = new Accessory('Roost thermostat fixture', uuid.generate('roost-mysa-production-wire-fixture'));
  t.after(() => accessory.destroy());
  accessory.getService(Service.AccessoryInformation)
    .setCharacteristic(Characteristic.Manufacturer, 'Empowered Homes Inc.')
    .setCharacteristic(Characteristic.Model, 'BB-V1-0');
  configure?.(accessory);
  const listening = once(accessory, 'listening');
  await accessory.publish({ username: id, pincode: pin, bind: address, port: 0 });
  const [port] = await listening;
  return { accessory, adapter: fixtureTransport(port), port };
}

test('real loopback HAP pairs, authenticates ambient reads, and removes only Roost without cascading', { timeout: 25_000 }, async (t) => {
  let thermostat;
  let temperature = 19.5;
  const { accessory, adapter, port } = await publishFixture(t, fixture => {
    thermostat = fixture.addService(Service.Thermostat, 'Fixture');
    thermostat.getCharacteristic(Characteristic.CurrentTemperature).onGet(() => temperature);
    thermostat.getCharacteristic(Characteristic.CurrentRelativeHumidity).onGet(() => 42);
    thermostat.getCharacteristic(Characteristic.TargetTemperature).onGet(() => 22);
    thermostat.getCharacteristic(Characteristic.CurrentHeatingCoolingState).onGet(() => 1);
    thermostat.getCharacteristic(Characteristic.TargetHeatingCoolingState).onGet(() => 0);
    thermostat.getCharacteristic(Characteristic.TemperatureDisplayUnits).onGet(() => 1);
    thermostat.getCharacteristic(Characteristic.HeatingThresholdTemperature).onGet(() => 18);
  });
  const wire = { reads: [], writes: [], removals: [] };
  accessory._server.prependListener('get-characteristics', (_connection, request) => wire.reads.push(request.ids));
  accessory._server.prependListener('set-characteristics', (...args) => wire.writes.push(args));
  accessory._server.prependListener('remove-pairing', (_connection, controllerId) => wire.removals.push(controllerId));
  const [discovered] = await adapter.discover();
  const { endpoint } = discovered;
  const rechecked = await adapter.verify(discovered);
  assert.deepEqual(rechecked, discovered);
  let pairConfirmations = 0;
  const trace = [];
  const pairing = JSON.parse(JSON.stringify(await adapter.pair(endpoint, pin, () => { pairConfirmations++; },event=>trace.push(event))));
  assert.equal(pairConfirmations, 1);
  assert.match(trace.join('\n'), /^step=pair-setup-start event=http-headers status=200 framing=(?:content-length|transfer-encoding)$/m);
  assert.equal(trace.filter(event=>event.endsWith('event=http-complete')).length,3);
  assert.ok(trace.includes('step=pairing-receipt event=phase'));
  assert.equal(Object.values(pairing).includes(pin), false);
  await assert.rejects(adapter.pair(rechecked.endpoint, pin), /availability could not be confirmed/);
  const extra = {setpointC:22,currentMode:'heat',targetMode:'off',displayUnits:'fahrenheit',heatingThresholdC:18,
    model:'BB-V1-0',firmwareVersion:'0.0.0'};
  assert.deepEqual(await adapter.read(endpoint, pairing), { temperatureC: 19.5, humidityPercent: 42, ...extra });
  temperature = 21.5;
  assert.deepEqual(await adapter.read(endpoint, pairing), { temperatureC: 21.5, humidityPercent: 42, ...extra });
  const ambient = [Characteristic.CurrentTemperature, Characteristic.CurrentRelativeHumidity, Characteristic.TargetTemperature,
    Characteristic.CurrentHeatingCoolingState, Characteristic.TargetHeatingCoolingState, Characteristic.TemperatureDisplayUnits,
    Characteristic.HeatingThresholdTemperature].map(type => thermostat.getCharacteristic(type));
  const info = accessory.getService(Service.AccessoryInformation);
  ambient.push(info.getCharacteristic(Characteristic.Model), info.getCharacteristic(Characteristic.FirmwareRevision));
  const ids = ambient.map(({iid}) => ({aid:1,iid}));
  const requests = [ids.slice(0,1), ids.slice(1)];
  assert.deepEqual(wire.reads, [...requests, ...requests]);
  assert.deepEqual(wire.writes, []);

  // Replace the saved accessory key, keeping the same destination and advertised identity.
  await assert.rejects(adapter.read(endpoint, { ...pairing, AccessoryLTPK: 'ab'.repeat(32) }), /ambient reading/);
  assert.deepEqual(wire.reads, [...requests, ...requests]);
  info.getCharacteristic(Characteristic.Model).updateValue(`Mysa-${endpoint.id.replaceAll(':', '_')}`);
  const {model: _model, ...safe} = extra;
  assert.deepEqual(await adapter.read(endpoint, pairing), {temperatureC:21.5, humidityPercent:42, ...safe});
  const listeners = accessory._server.listeners('get-characteristics');
  accessory._server.removeAllListeners('get-characteristics');
  let requiredReplyAt = 0;
  accessory._server.on('get-characteristics', (connection, request, callback) => {
    if (request.ids.length !== 1) return;
    const respond = () => { for (const listener of listeners) listener(connection, request, callback); };
    const wait = requiredReplyAt - performance.now();
    if (wait > 0) setTimeout(respond, wait);
    else respond();
  });
  assert.deepEqual(await adapter.read(endpoint, pairing), {temperatureC:21.5, humidityPercent:null});
  const budget = 3_000;
  requiredReplyAt = performance.now() + budget - 450;
  assert.deepEqual(await fixtureTransport(port, budget).read(endpoint, pairing), {temperatureC:21.5, humidityPercent:null});

  const controller = Buffer.from(pairing.iOSDevicePairingID, 'hex').toString('ascii');
  const accessoryPairings = accessory._accessoryInfo;
  const sibling = '69566f3b-e4fa-4f01-a42b-272aaa568139';
  accessoryPairings.addPairedClient(sibling, Buffer.alloc(32, 0xaa), 0);
  await assert.rejects(adapter.unpair(endpoint, pairing), /safely remove/);
  assert.equal(accessoryPairings.isPaired(controller), true);
  assert.equal(accessoryPairings.isPaired(sibling), true);
  assert.deepEqual(wire.removals, []);
  accessoryPairings.updatePermission(sibling, 1);
  let unpairConfirmations = 0;
  await adapter.unpair(endpoint, pairing, () => { unpairConfirmations++; });
  assert.equal(unpairConfirmations, 1);
  assert.deepEqual(wire.removals, [controller]);
  assert.equal(accessoryPairings.isPaired(controller), false);
  assert.equal(accessoryPairings.isPaired(sibling), true);
  assert.deepEqual(wire.writes, []);
  await assert.rejects(adapter.read(endpoint, pairing), /ambient reading/);
});

test('real loopback HAP commits Pair Setup even when the final reply is lost', { timeout: 15_000 }, async (t) => {
  let connection;
  let controller;
  const { accessory, adapter } = await publishFixture(t, fixture => {
    const commit = fixture.handleInitialPairSetupFinished.bind(fixture);
    fixture.handleInitialPairSetupFinished = (controllerId, publicKey, reply) => {
      commit(controllerId, publicKey, error => {
        if (error) return reply(error);
        // Homebridge has saved the pairing. Close only the fixture socket instead of sending M6.
        controller = controllerId;
        connection.close();
      });
    };
  });
  accessory._server.httpServer.once('connection-opened', opened => { connection = opened; });
  const [{ endpoint }] = await adapter.discover();
  let confirmations = 0;
  assert.equal(AccessoryInfo.load(id).paired(), false);
  await assert.rejects(adapter.pair(endpoint, pin, () => { confirmations++; }), {stage:'pair-setup-finish'});
  assert.equal(typeof controller, 'string');
  assert.equal(AccessoryInfo.load(id).isPaired(controller), true);
  assert.equal(confirmations, 0);
});

test('real loopback HAP commits Remove Pairing even when the final reply is lost', { timeout: 15_000 }, async (t) => {
  let removedController;
  const { adapter } = await publishFixture(t, fixture => {
    const commit = fixture.handleRemovePairing.bind(fixture);
    fixture.handleRemovePairing = (connection, controllerId, reply) => {
      commit(connection, controllerId, error => {
        if (error) return reply(error);
        // Keep the real authenticated removal and drop only its success response.
        removedController = controllerId;
        connection.close();
      });
    };
  });
  const [{ endpoint }] = await adapter.discover();
  const pairing = await adapter.pair(endpoint, pin);
  const controller = Buffer.from(pairing.iOSDevicePairingID, 'hex').toString('ascii');
  let confirmations = 0;
  assert.equal(AccessoryInfo.load(id).isPaired(controller), true);
  await assert.rejects(adapter.unpair(endpoint, pairing, () => { confirmations++; }), Error);
  assert.equal(removedController === controller, true, 'fixture removed the enrolled controller');
  assert.equal(AccessoryInfo.load(id).isPaired(controller), false);
  assert.equal(confirmations, 0);
});

test('deadline and caller cancellation close a stalled real Pair Verify connection', { timeout: 10_000 }, async (t) => {
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.resume();
  });
  t.after(() => { sockets.forEach(socket => socket.destroy()); server.close(); });
  server.listen(0, address);
  await once(server, 'listening');
  const endpoint = { address, port: server.address().port, id, featureFlags: 0 };
  const pairing = { AccessoryPairingID: Buffer.from(id).toString('hex'), AccessoryLTPK: 'ab'.repeat(32),
    iOSDevicePairingID: Buffer.from('69566f3b-e4fa-4f01-a42b-272aaa568139').toString('hex'),
    iOSDeviceLTSK: 'aa'.repeat(64), iOSDeviceLTPK: '01'.repeat(32) };
  const adapter = fixtureTransport(endpoint.port, 1_500);
  for (const cancel of [false, true]) {
    const abort = new AbortController();
    const connected = once(server, 'connection');
    const failure = assert.rejects(adapter.read(endpoint, pairing, abort.signal), cancel ? /cancelled/ : /timed out/);
    const [socket] = await connected;
    const closed = once(socket, 'close');
    if (cancel) abort.abort();
    await failure;
    await closed;
    assert.equal(sockets.size, 0);
  }
});
