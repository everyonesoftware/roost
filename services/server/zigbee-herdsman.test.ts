import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Controller, Zcl } from 'zigbee-herdsman';
import { startServer } from './main.js';
import type { HerdsmanCandidate, HerdsmanController } from './zigbee-herdsman.js';

const path = '/api/v1/settings/zigbee/petsafe';
const network = '0123456789abcdef', ieee = '00124b0002f02f99';
const target = {port:'COM98',instanceId:'fixture-ember-interface'};

test('pinned herdsman supplies the expected PetSafe ZCL definitions', () => {
  assert.equal(typeof Controller,'function');
  const door = Zcl.Utils.getCluster('closuresDoorLock');
  assert.equal(door.ID,0x0101);
  assert.equal(door.commands.lockDoor.ID,0);
  assert.equal(door.commands.unlockDoor.ID,1);
  assert.equal(door.attributes.lockState.ID,0);
  assert.equal(Zcl.Utils.getCluster('genPowerCfg').attributes.batteryVoltage.ID,0x20);
});

test('Ember candidate binds and reports an enrolled door without opening pairing or replaying control', async () => {
  const scratch = process.env.ROOST_TEST_TMP ?? resolve('.test-data');
  mkdirSync(scratch,{recursive:true});
  const dir = mkdtempSync(join(scratch,'herdsman-'));
  const dbPath = join(dir,'private','roost.sqlite');
  const credentials = {username:'owner',password:'disposable herdsman fixture password'};
  let service: Awaited<ReturnType<typeof startServer>> | undefined;
  const writes: unknown[][] = [];
  const coordinatorEndpoint = {ID:1};
  let position = 1, stops = 0, disconnected = false, liveModel = 'different-model';
  const endpoint = {ID:12,profileID:0x0104,supportsInputCluster:(cluster: string) => ['closuresDoorLock','genPowerCfg'].includes(cluster),
    async bind(cluster: string,peer: unknown) { assert.equal(peer,coordinatorEndpoint); writes.push(['bind',cluster]); },
    async configureReporting(cluster: string, attributes: unknown[], options: {disableRecovery:boolean}) {
      assert.equal(options.disableRecovery,true); writes.push(['report',cluster,...attributes]);
    },
    async command(cluster: string,action: string,_payload: unknown,options: {disableRecovery:boolean;sendPolicy:string}) {
      assert.equal(options.disableRecovery,true);
      assert.equal(options.sendPolicy,'immediate');
      writes.push(['command',cluster,action]);
      position = 2;
      throw new Error('lost response');
    },
    async read(cluster: string) {
      if (cluster === 'genBasic') return {manufacturerName:'PetSafe',modelId:liveModel};
      return cluster === 'closuresDoorLock' ? {lockState:position} : {batteryVoltage:57};
    },
  };
  const device = {ieeeAddr:`0x${ieee}`,manufacturerName:'PetSafe',modelID:'APA11-113808',getEndpoint:(id: number) => id === 12 ? endpoint : undefined};
  const controller = Object.assign(new EventEmitter(),{
    async start() { return 'resumed'; }, async stop() { stops++; },
    getNetworkParameters:async () => ({extendedPanID:`0x${network}`}),
    isAdapterDisconnected:() => disconnected,
    getDevicesByType:() => [{getEndpoint:(id: number) => id === 1 ? coordinatorEndpoint : undefined}],
    getDeviceByIeeeAddr:(address: string) => address === device.ieeeAddr ? device : undefined,
    permitJoin() { throw new Error('Roost must not call permitJoin'); },
  });
  const config: HerdsmanCandidate = {target,dedicatedCoordinator:true,
    options:{network:{panID:1234,extendedPanID:[...Buffer.from(network,'hex').reverse()],networkKey:Array(16).fill(7),networkKeyDistribute:false,channelList:[15]},
      adapter:{disableLED:false},transport:{path:target.port,adapter:'ember'},databasePath:join(dir,'private','zigbee-devices.db'),
      databaseBackupPath:join(dir,'private','zigbee-devices.bak'),backupPath:join(dir,'private','zigbee-coordinator.json'),acceptJoiningDeviceHandler:async () => true},
    createController(options) {
      assert.notEqual(options.acceptJoiningDeviceHandler,config.options.acceptJoiningDeviceHandler);
      return controller as unknown as HerdsmanController;
    },
  };
  try {
    service = await startServer({dbPath,port:0,zigbeeHerdsman:config});
    const call = (route: string, token?: string, data?: object) => fetch(service!.url + route,{
      method:data === undefined ? 'GET' : 'POST',
      headers:{...(token && {Authorization:`Bearer ${token}`}),...(data && {'Content-Type':'application/json'})},
      body:data && JSON.stringify(data),
    });
    const response = await call('/api/v1/auth/setup',undefined,credentials);
    assert.equal(response.status,201);
    const token = response.headers.get('x-roost-session')!;
    assert.equal((await call(path+'/pair',token,{confirm:true})).status,409);
    assert.equal((await call('/api/v1/settings/zigbee/coordinators',token)).status,409);
    assert.equal((await call(path+'/reporting',token,{confirm:true})).status,409);
    const existing = {ieee:ieee.match(/../g)!.join(':'),confirm:true};
    assert.equal((await call(path+'/existing',undefined,existing)).status,401);
    assert.equal((await call(path+'/existing',token,{...existing,confirm:false})).status,422);
    assert.deepEqual(await (await call(path+'/existing',token,existing)).json(),{outcome:'unconfirmed',device:null});
    liveModel = 'APA11-113808';
    position = 0xff;
    assert.deepEqual(await (await call(path+'/existing',token,existing)).json(),{outcome:'unconfirmed',device:null});
    position = 1;
    const enrolled = await (await call(path+'/existing',token,existing)).json();
    assert.equal(enrolled.outcome,'enrolled');
    assert.equal(enrolled.device.lock_state,'locked');
    assert.doesNotMatch(JSON.stringify(enrolled),new RegExp(`${ieee}|${network}`));
    assert.equal((await call(path+'/existing',token,existing)).status,409);
    assert.equal((await call(path+'/control',token,{confirm:true,action:'unlock'})).status,409);
    assert.equal(writes.length,0);
    assert.equal((await call(path+'/reporting',undefined,{confirm:true})).status,401);
    assert.equal((await call(path+'/reporting',token,{})).status,422);
    assert.deepEqual(await (await call(path+'/reporting',token,{confirm:true})).json(),{outcome:'configured'});
    assert.deepEqual(writes,[['bind','closuresDoorLock'],['report','closuresDoorLock',{attribute:'lockState',minimumReportInterval:0,maximumReportInterval:300}],
      ['bind','genPowerCfg'],['report','genPowerCfg',{attribute:'batteryVoltage',minimumReportInterval:60,maximumReportInterval:3600,reportableChange:1}]]);
    const report = (cluster: string, data: object, type = 'attributeReport', source = endpoint) => controller.emit('message',{type,device,endpoint:source,cluster,data});
    report('closuresDoorLock',{lockState:2},'readResponse');
    report('closuresDoorLock',{lockState:2},'attributeReport',{...endpoint});
    assert.deepEqual((await (await call(path,token)).json()).device,enrolled.device);
    report('closuresDoorLock',{lockState:1});
    report('genPowerCfg',{batteryVoltage:56});
    const state = (await (await call(path,token)).json()).device;
    assert.equal(state.lock_state,'locked');
    assert.equal(state.battery_volts,5.6);
    assert.ok(state.seen_at);
    assert.equal((await (await call(path+'/read',token,{})).json()).outcome,'confirmed');
    const action = await (await call(path+'/control',token,{action:'unlock',confirm:true})).json();
    assert.equal(action.outcome,'unconfirmed');
    assert.equal(action.device.lock_state,'unlocked');
    report('closuresDoorLock',{lockState:1});
    assert.equal((await (await call(path,token)).json()).device.lock_state,'locked');
    assert.equal((await call(path+'/control',token,{action:'unlock',confirm:true})).status,409);
    assert.deepEqual(writes.filter(([op])=>op==='command'),[['command','closuresDoorLock','unlockDoor']]);
    disconnected = true;
    controller.emit('adapterDisconnected');
    report('closuresDoorLock',{lockState:2});
    assert.equal((await (await call(path,token)).json()).device.lock_state,'locked');
  } finally {
    await service?.close();
    rmSync(dir,{recursive:true,force:true});
  }
  assert.equal(stops,1);
  assert.equal(controller.listenerCount('message'),0);
});
