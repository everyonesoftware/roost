import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { petSafeSettings, type PetSafeTransport } from './petsafe-zigbee.js';
import { Problem } from './http.js';
import { startServer } from './main.js';

const target = {port:'COM7',instanceId:'USB\\VID_10C4&PID_8A2A&MI_01\\TEST'};
const network = 'efab0123456789ab';
const ieee = 'efab0123456789cd';
const paths = '/api/v1/settings/zigbee/petsafe';
const post = (body: object = {}) => new Request('http://localhost', {method:'POST',body:JSON.stringify(body), headers:{'Content-Type':'application/json'}});
const observed = {stage:'paired',network,ieee,endpoint:12,batteryVolts:5.7,lockState:'locked' as const,joinOpened:true,joinClosed:true};

function dbAt(path: string) {
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL,id TEXT NOT NULL,body BLOB NOT NULL,PRIMARY KEY(kind,id)) WITHOUT ROWID');
  return db;
}

test('PetSafe binds only a Roost-created network, saves one verified door, and never confirms unknown or mismatched results', async () => {
  const scratch = resolve('.test-data');
  mkdirSync(scratch,{recursive:true});
  const dir = mkdtempSync(join(scratch,'roost-petsafe-'));
  const path = join(dir,'roost.sqlite');
  let db = dbAt(path);
  try {
    let reply: Awaited<ReturnType<PetSafeTransport>> = observed;
    const calls: Parameters<PetSafeTransport>[1][] = [];
    let now = 100_000;
    const transport: PetSafeTransport = async (_target, command, authorize) => {
      assert.deepEqual(_target,target);
      await authorize();
      calls.push(command);
      return reply;
    };
    let app = petSafeSettings(db,transport,()=>now);
    const route = (op: string, body: object = {}, allowed = true) => app.route(post(body),paths+'/'+op,
      async () => { if (!allowed) throw new Problem(403,'denied'); }, id=>id==='scan-id' ? target : undefined);
    const pair = () => route('pair',{test_id:'scan-id',confirm:true});
    assert.equal(app.canPair(target,network),false);
    await assert.rejects(pair(), {status:409});
    app.recordNetwork(target,network);
    assert.equal(app.canPair({...target, port:'COM8'},network),true);
    assert.equal(app.canPair({...target,instanceId:'other'},network),false);
    assert.equal(app.canPair(target,'aa00000000000000'),false);
    await assert.rejects(route('pair',{test_id:'scan-id'}),{status:422});
    await assert.rejects(route('pair',{test_id:'scan-id',confirm:true},false),{status:403});
    assert.deepEqual(calls,[]);
    reply = {...observed,lockState:undefined};
    const partial = await (await pair()).json();
    assert.equal(partial.outcome,'unconfirmed');
    assert.deepEqual(partial.pairing,{identity_verified:true,lock_state_read:false,join_opened:true,join_closed:true});
    assert.equal(partial.device,null);
    assert.doesNotMatch(JSON.stringify(partial),/efab|USB|COM7/);
    reply = {...observed,endpoint:1};
    const wrongEndpoint = await (await pair()).json();
    assert.equal(wrongEndpoint.outcome,'unconfirmed');
    assert.deepEqual(wrongEndpoint.pairing,{identity_verified:false,lock_state_read:false,join_opened:true,join_closed:true});
    assert.equal(wrongEndpoint.device,null);
    assert.equal(app.canPair(target,network),true);
    calls.length = 0;
    reply = observed;
    let result = await (await pair()).json();
    assert.equal(result.outcome,'confirmed');
    assert.equal(result.device.battery_volts,5.7);
    assert.equal(result.device.lock_state,'locked');
    assert.deepEqual(result.pairing,{identity_verified:true,lock_state_read:true,join_opened:true,join_closed:true});
    await assert.rejects(route('control',{action:'unlock',confirm:true}),{status:409});
    assert.doesNotMatch(JSON.stringify(result), /efab|USB|COM7/);
    assert.deepEqual(calls,[{kind:'pair',network}]);
    assert.equal(app.canPair(target,network),false);
    await assert.rejects(pair(),{status:409});
    db.close();
    db = dbAt(path);
    app = petSafeSettings(db,transport,()=>now);
    assert.equal((await (await app.route(new Request('http://localhost'),paths,async()=>{},()=>undefined)).json()).device.lock_state,'locked');
    // Navigation/restart must not implicitly re-pair or send a write.
    assert.equal(calls.length,1);
    now += 61_000;
    await assert.rejects(route('control',{action:'unlock',confirm:true}),{status:409});
    reply = {...observed,stage:'read',ieee:'1122334455667788'};
    result = await (await route('read')).json();
    assert.equal(result.outcome,'unconfirmed');
    await assert.rejects(route('control',{action:'unlock',confirm:true}),{status:409});
    reply = {...observed,stage:'read'};
    assert.equal((await (await route('read')).json()).outcome,'confirmed');
    assert.deepEqual(calls.at(-1),{kind:'read',network,ieee,endpoint:12});
    reply = {...observed,stage:'controlled'}; // Matching identity, but unchanged physical lock state.
    assert.equal((await (await route('control',{action:'unlock',confirm:true})).json()).outcome,'unconfirmed');
    await assert.rejects(route('control',{action:'unlock',confirm:true}),{status:409});
    reply = {...observed,stage:'read'};
    await route('read');
    reply = {...observed,stage:'controlled',lockState:'unlocked'};
    assert.equal((await (await route('control',{action:'unlock',confirm:true})).json()).device.lock_state,'unlocked');
    assert.deepEqual(calls.at(-1),{kind:'unlock',network,ieee,endpoint:12});
  } finally {
    db.close();
    rmSync(dir,{recursive:true,force:true});
  }
});

test('owner API redacts network data, keeps the door across restart, and does not replay a failed write', async () => {
  const scratch = resolve('.test-data');
  mkdirSync(scratch,{recursive:true});
  const dir = mkdtempSync(join(scratch,'roost-petsafe-http-'));
  const dbPath = join(dir,'private','roost.sqlite');
  let writes = 0;
  let reportAfterWrite = false;
  let opened = false;
  const settings: Parameters<typeof startServer>[0] = {dbPath,port:0,
    async zigbeeDiscovery() { return {supported:true,coordinators:[{...target,model:'Nortek HUSBZB-1'}]}; },
    async zigbeeTest(_target,_check,create,authorize) {
      await authorize?.();
      return {stage:create ? 'formation_verified' : 'network_checked',elapsed_ms:30,ezsp_version:4,network_state:'saved',network};
    },
    async petSafeTransport(_target,cmd,authorize) {
      await authorize();
      if (cmd.kind==='lock' || cmd.kind==='unlock') {
        writes++;
        return reportAfterWrite ? {...observed,stage:'control_unconfirmed',lockState:'not_fully_locked'} : {stage:'worker_timeout'};
      }
      return {...observed,stage:cmd.kind==='pair' ? 'paired' : 'read',joinOpened:opened};
    },
  };
  let server = await startServer(settings);
  try {
    const password = 'disposable PetSafe integration password';
    const setup = await fetch(`${server.url}/api/v1/auth/setup`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'petsafe-owner',password})});
    assert.equal(setup.status,201);
    const token = setup.headers.get('x-roost-session');
    assert.ok(token);
    const request = (route: string, body?: object, origin?: string) => fetch(server.url+route, {
      method:body ? 'POST' : 'GET',headers:{Authorization:`Bearer ${token}`,...(body && {'Content-Type':'application/json'}),...(origin && {Origin:origin})},
      ...(body && {body:JSON.stringify(body)}),
    });
    const coordinator = '/api/v1/settings/zigbee';
    const scan = async () => (await (await request(coordinator+'/coordinators')).json()).coordinators[0].test_id;
    assert.equal((await fetch(server.url+paths)).status,401);
    const create = await request(coordinator+'/create-network',{test_id:await scan(),confirm:true});
    assert.equal(create.status,200);
    assert.doesNotMatch(await create.text(),new RegExp(network));
    const selection = await scan();
    assert.equal((await request(paths+'/pair',{test_id:selection,confirm:true})).status,409);
    const preflight = await request(coordinator+'/check-network',{test_id:selection});
    const readiness = await preflight.json();
    assert.equal(readiness.commissioning,true);
    assert.equal(readiness.commissioning_status,'ready');
    assert.equal((await request(paths+'/pair',{test_id:selection,confirm:true},'https://wrong.example')).status,403);
    const pair = await request(paths+'/pair',{test_id:selection,confirm:true});
    assert.equal(pair.headers.get('cache-control'),'no-store');
    const closedOnly = await pair.json();
    assert.equal(closedOnly.outcome,'unconfirmed');
    assert.equal(closedOnly.pairing.join_opened,false);
    assert.equal(closedOnly.join_closed,true);
    assert.equal((await (await request(paths)).json()).device,null);
    assert.equal((await request(paths+'/pair',{test_id:selection,confirm:true})).status,409);
    opened = true;
    const fresh = await scan();
    assert.equal((await request(coordinator+'/check-network',{test_id:fresh})).status,200);
    assert.equal((await (await request(paths+'/pair',{test_id:fresh,confirm:true})).json()).outcome,'confirmed');
    await server.close();
    server = await startServer(settings);
    assert.equal((await (await request(paths)).json()).device.lock_state,'locked');
    assert.equal((await request(paths+'/control',{action:'unlock',confirm:true})).status,409);
    assert.equal((await (await request(paths+'/read',{})).json()).outcome,'confirmed');
    assert.equal((await (await request(paths+'/control',{action:'unlock',confirm:true})).json()).outcome,'unconfirmed');
    assert.equal((await request(paths+'/control',{action:'unlock',confirm:true})).status,409);
    assert.equal(writes,1);
    reportAfterWrite = true;
    assert.equal((await (await request(paths+'/read',{})).json()).outcome,'confirmed');
    const actual = await (await request(paths+'/control',{action:'unlock',confirm:true})).json();
    assert.equal(actual.outcome,'unconfirmed');
    assert.equal(actual.readback_verified,true);
    assert.equal(actual.device.lock_state,'not_fully_locked');
    assert.equal((await request(paths+'/control',{action:'unlock',confirm:true})).status,409);
    assert.equal(writes,2);
    // Replacing the network forgets the door on the old one; an ordinary create never does.
    assert.equal((await request(coordinator+'/create-network',{test_id:await scan(),confirm:true,replace:'yes'})).status,422);
    assert.equal((await request(coordinator+'/create-network',{test_id:await scan(),confirm:true})).status,200);
    assert.deepEqual((await (await request(paths)).json()).device,actual.device);
    assert.equal((await request(coordinator+'/create-network',{test_id:await scan(),confirm:true,replace:true})).status,200);
    assert.equal((await (await request(paths)).json()).device,null);
    const replaced = await scan();
    assert.equal((await (await request(coordinator+'/check-network',{test_id:replaced})).json()).commissioning,true);
    assert.equal((await (await request(paths+'/pair',{test_id:replaced,confirm:true})).json()).outcome,'confirmed');
    await server.close();
    server = await startServer({...settings,petSafeTransport:undefined});
    assert.equal((await (await request(paths)).json()).device.lock_state,'locked');
    const nativeSelection = await scan();
    const nativeCheck = await (await request(coordinator+'/check-network',{test_id:nativeSelection})).json();
    assert.equal(nativeCheck.commissioning,false);
    assert.equal(nativeCheck.commissioning_status,'not_ready');
    assert.equal((await request(paths+'/pair',{test_id:nativeSelection,confirm:true})).status,409);
  } finally {
    await server.close();
    rmSync(dir,{recursive:true,force:true});
  }
});

test('PetSafe pairing records each attempt with the join trace and no identifiers', async () => {
  using db = dbAt(':memory:');
  const logged: unknown[][] = [];
  const app = petSafeSettings(db,async () => ({stage:'no_device',network,joinTrace:'channel=15'}),Date.now,
    undefined,undefined,(...entry) => { logged.push(entry); });
  app.recordNetwork(target,network);
  await app.route(post({test_id:'scan-id',confirm:true}),paths+'/pair',async () => {},() => target);
  assert.deepEqual(logged,[['petsafe-pairing','stage=no_device channel=15']]);
});
