import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { startServer } from './main.js';
import { createZigbeeDiscovery } from './zigbee.js';

const path = '/api/v1/settings/zigbee/coordinators';
const credentials = {username:'owner', password:'disposable Zigbee fixture password'};

test('only an owner can scan the server for Zigbee coordinators', {timeout:15_000}, async context => {
  const scratch = process.env.ROOST_TEST_TMP ?? resolve('.test-data');
  mkdirSync(scratch, {recursive:true});
  const dir = mkdtempSync(join(scratch, 'roost-zigbee-'));
  const detected = {supported:true, coordinators:[{model:'Nortek HUSBZB-1' as const, port:'COM7'}]};
  let scans = 0, fail = false, release: (() => void) | undefined, entered: (() => void) | undefined;
  const fixture = {zigbeeDiscovery:async () => {
    scans++;
    if (fail) throw new Error('private USB instance ID should not appear');
    if (entered) await new Promise<void>(resolve => { release = resolve; entered?.(); });
    return detected;
  }};
  const server = await startServer({dbPath:join(dir, 'private', 'roost.sqlite'), port:0, ...fixture});
  context.after(async () => {
    release?.();
    try { await server.close(); }
    finally { rmSync(dir, {recursive:true, force:true}); }
  });
  const call = (target: string, method = 'GET', token?: string, body?: unknown, origin?: string) => fetch(server.url + target, {
    method,
    headers:{...(token && {Authorization:`Bearer ${token}`}), ...(origin && {Origin:origin}), ...(body !== undefined && {'Content-Type':'application/json'})},
    body:body === undefined ? undefined : JSON.stringify(body),
  });
  const setup = await call('/api/v1/auth/setup','POST',undefined,credentials);
  assert.equal(setup.status, 201);
  const owner = setup.headers.get('x-roost-session')!;
  assert.equal((await call('/api/v1/accounts','POST',owner,{...credentials, username:'member'})).status, 201);
  const signin = await call('/api/v1/auth/sign-in','POST',undefined,{...credentials, username:'member'});
  assert.equal(signin.status, 200);
  const member = signin.headers.get('x-roost-session')!;
  assert.equal((await call(path)).status, 401);
  assert.equal((await call(path,'GET',member)).status, 403);
  assert.equal((await call(path,'GET',owner,undefined,'https://other.example')).status, 403);
  const post = await call(path,'POST',owner,{});
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET');
  assert.equal((await call(path,'HEAD',owner)).status, 405);
  assert.equal(scans, 0);
  try {
    const started = new Promise<void>(resolve => { entered = resolve; });
    const first = call(path,'GET',owner);
    await started;
    const second = await call(path,'GET',owner);
    assert.equal(second.status, 429);
    release?.();
    const response = await first;
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), detected);
  } finally { release?.(); entered = undefined; }
  assert.equal(scans, 1);
  fail = true;
  const unavailable = await call(path,'GET',owner);
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), {error:'Could not scan for Zigbee coordinators'});
  fail = false;
  assert.deepEqual(await (await call(path,'GET',owner)).json(), detected);
});

test('Zigbee detection uses the assigned port of the exact USB interface, not a display label', async () => {
  const hub = (id: string, PortName: string | null, FriendlyName: string | null, Status = 'OK') =>
    ({InstanceId:`USB\\VID_10C4&PID_8A2A&${id}`, PortName, FriendlyName, Status});
  const discover = createZigbeeDiscovery('win32', async () => [
    hub('MI_00\\private-zwave', 'COM6', 'HubZ Z-Wave (COM6)'),
    hub('MI_01\\private-zigbee', 'COM15', 'HubZ (COM6)'),
    hub('MI_01\\private-missing-driver', null, 'HubZ (COM11)'),
    hub('MI_01\\private-other', 'com7', null),
    hub('MI_01\\private-error', 'COM12', 'HubZ (COM12)', 'Error'),
    hub('MI_011\\private-not-match', 'COM19', 'HubZ (COM19)'),
    {InstanceId:'USB\\VID_1111&PID_2222&MI_01\\private-unrelated', PortName:'COM3', FriendlyName:'Zigbee (COM3)', Status:'OK'},
  ]);
  assert.deepEqual(await discover(), {supported:true, coordinators:['COM7','COM15',null,null].map(port => ({model:'Nortek HUSBZB-1',port}))});
});

test('unsupported hosts do not launch the Windows inventory and inventory failure is not an empty scan', async () => {
  const inventory = async () => { throw new Error('inventory failure'); };
  assert.deepEqual(await createZigbeeDiscovery('linux', inventory)(), {supported:false, coordinators:[]});
  await assert.rejects(createZigbeeDiscovery('win32', inventory)(), /inventory failure/);
  await assert.rejects(createZigbeeDiscovery('win32', async () => null)(), /Invalid Windows USB inventory/);
  assert.deepEqual(await createZigbeeDiscovery('win32', async () => [])(), {supported:true, coordinators:[]});
});
