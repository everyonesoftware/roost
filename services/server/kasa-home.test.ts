import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { startServer } from './main.js';
import type { KasaAdapter } from './kasa.js';

const base = '/api/v1/integrations/kasa';
const devices = '/api/v1/devices';
const password = 'disposable Kasa test password';
const credentials = (username: string) => ({username, password});
function latch() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return {ready, release};
}

async function fixture(t: TestContext, kasaAdapter: KasaAdapter) {
  const scratch = process.env.ROOST_TEST_TMP ?? resolve('.test-data');
  mkdirSync(scratch, {recursive: true, mode: 0o700});
  const dir = mkdtempSync(join(scratch, 'kasa-home-'));
  const dbPath = join(dir, 'private', 'roost.sqlite');
  const options = {dbPath, port: 0, kasaAdapter};
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  t.after(async () => { await server?.close(); rmSync(dir, {recursive: true, force: true}); });
  server = await startServer(options);
  const call = async (route: string, status: number, method = 'GET', body?: unknown, session?: string, extra: Record<string, string> = {}, allow?: string) => {
    const content = body === undefined ? undefined : JSON.stringify(body);
    const headers = {...(content && {'Content-Type':'application/json','Content-Length':String(Buffer.byteLength(content))}),
      ...(session && {Authorization:`Bearer ${session}`}), ...extra};
    const result = await new Promise<{status: number; text: string; session?: string; allow?: string}>( (done, reject) => {
      const req = request(`${server!.url}${route}`, {method, headers, signal: AbortSignal.timeout(9500)}, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => done({status: res.statusCode!, text: Buffer.concat(chunks).toString(), session: res.headers['x-roost-session'] as string | undefined, allow:res.headers.allow}));
      });
      req.on('error', reject);
      req.end(content);
    });
    assert.equal(result.status, status, `${method} ${route}: ${result.text}`);
    if (allow) assert.equal(result.allow, allow);
    return {data: result.text ? JSON.parse(result.text) : undefined, session: result.session};
  };
  const owner = (await call('/api/v1/auth/setup', 201, 'POST', credentials('owner'))).session!;
  await call('/api/v1/accounts', 201, 'POST', credentials('member'), owner);
  const member = (await call('/api/v1/auth/sign-in', 200, 'POST', credentials('member'))).session!;
  return {call, owner, member, dbPath, async restart() {
    await server!.close(); server = undefined; server = await startServer(options);
  }};
}

async function enroll(f: Awaited<ReturnType<typeof fixture>>, room: string) {
  const {call, owner} = f;
  const scan = (await call(`${base}/discover`, 200, 'POST', {}, owner)).data;
  const ids: string[] = scan.devices.map(({id}: {id:string}) => id);
  await call(`${base}/import`, 201, 'POST', {scan_id:scan.scan_id,devices:ids.map(id => ({id,room}))}, owner);
  return ids;
}


test('sync groups persist, mirror physical and virtual changes, and can be paused by the owner', async t => {
  const plug = 'fixture-desk', second = 'fixture-hall';
  const state = new Map([[plug, false], [second, false]]);
  const writes: string[] = [];
  const fixtures = [
    {key:plug, address:'192.168.23.3', name:'Desk plug', model:'Fixture', kind:'switch' as const, on:false},
    {key:second, address:'192.168.23.4', name:'Hall switch', model:'Fixture', kind:'switch' as const, on:false},
  ];
  const live = (address: string) => {
    const device = fixtures.find(item => item.address === address)!;
    return {...device, on:state.get(device.key)!};
  };
  const f = await fixture(t, {
    async discover(){return fixtures;},
    async read(address){return live(address);},
    async power(address, key, on){
      assert.equal(live(address).key,key);
      state.set(key,on);
      writes.push(`${key}:${on}`);
      return live(address);
    },
  });
  const {call, owner, member} = f;
  const automations = '/api/v1/automations';
  await call(automations, 401);
  await call(automations, 403, 'POST', {}, member);
  await call(automations, 200, 'GET', undefined, member);
  const device_ids = await enroll(f,'Test');
  const draft = {device_ids, enabled:true, virtual_device_name:'Downstairs'};
  await call(automations, 422, 'POST', {...draft, device_ids:[device_ids[0],device_ids[0]]}, owner);
  const rule = (await call(automations, 201, 'POST', draft, owner)).data;
  assert.deepEqual((await call(automations, 200, 'GET', undefined, member)).data, [rule]);
  await call(automations, 409, 'POST', draft, owner);
  assert.deepEqual(writes, [], 'saving must not operate devices');
  await call(`${devices}/${device_ids[0]}`, 200, 'PATCH', {on:true}, member);
  assert.deepEqual(writes, [`${plug}:true`,`${second}:true`]);
  const virtual = async () => (await call(devices, 200, 'GET', undefined, member)).data.find(({id}: {id:string}) => id === rule.virtual_device_id);
  assert.equal((await virtual()).on, true);
  await call(`${devices}/${rule.virtual_device_id}`, 200, 'PATCH', {on:false}, member);
  assert.equal((await virtual()).on, false);
  assert.deepEqual(writes.slice(2).sort(), [`${plug}:false`,`${second}:false`].sort());
  state.set(plug, true);
  for (let attempt = 0; attempt < 28 && !state.get(second); attempt++) await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(state.get(second), true, 'out-of-band change should mirror without any browser reads');
  assert.deepEqual(writes.slice(4), [`${second}:true`]);
  for (let attempt = 0; attempt < 20 && (await virtual()).on !== true; attempt++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await virtual()).on, true, 'wait for confirmed group readback before pausing');
  await call(`${automations}/${rule.id}`, 403, 'PUT', {...draft,enabled:false}, member);
  await call(`${automations}/${rule.id}`, 200, 'PUT', {...draft,enabled:false}, owner);
  await call(`${devices}/${rule.virtual_device_id}`, 409, 'PATCH', {on:false}, member);
  await call(`${devices}/${device_ids[0]}`, 200, 'PATCH', {on:false}, member);
  assert.equal(state.get(second), true);
  await f.restart();
  const [saved] = (await call(automations, 200, 'GET', undefined, owner)).data;
  assert.deepEqual(saved, {...rule,enabled:false});
  assert.equal((await virtual()).on, undefined, 'mixed group has no confirmed binary state');
  const virtualPath = `${devices}/${rule.virtual_device_id}`;
  await call(virtualPath + '/history', 404, 'GET', undefined, member);
  await call(virtualPath + '/metadata', 404, 'HEAD', undefined, member);
  await call(virtualPath + '/metadata', 404, 'PUT', {name:'Virtual',room:'Office',icon:'plug'}, owner);
  await call(`${virtualPath}/name`, 401, 'PUT', {name:'New sync name'});
  await call(`${virtualPath}/name`, 403, 'PUT', {name:'New sync name'}, member);
  await call(`${virtualPath}/name`, 422, 'PUT', {name:'x'.repeat(65)}, owner);
  const renamed = (await call(`${virtualPath}/name`, 200, 'PUT', {name:'  New sync name  '}, owner)).data;
  assert.equal(renamed.id, rule.virtual_device_id);
  assert.equal(renamed.name, 'New sync name');
  assert.deepEqual((await call(automations, 200, 'GET', undefined, owner)).data, [{...saved, virtual_device_name:'New sync name'}]);
  await call(virtualPath, 403, 'DELETE', undefined, member);
  const writesBefore = writes.length;
  assert.deepEqual((await call(virtualPath, 200, 'DELETE', undefined, owner)).data, {id:rule.virtual_device_id});
  await f.restart();
  assert.equal(await virtual(), undefined);
  await call(virtualPath, 404, 'PATCH', {on:true}, member);
  assert.deepEqual((await call(automations, 200, 'GET', undefined, owner)).data, [{...saved, virtual_device_name:null, virtual_device_id:null}]);
  assert.equal(writes.length, writesBefore, 'renaming and removing a virtual control never commands its members');
});

test('owner can rename and remove disconnected Kasa devices without commanding hardware', async t => {
  const fixtures = ['Desk lamp', 'Hall switch', 'Spare plug'].map((name,i) => ({
    key:`fixture-${i}`, address:`192.168.23.${10+i}`, name, model:'Fixture', kind:'switch' as const, on:false,
  }));
  let requests = 0, offline = false;
  const f = await fixture(t, {
    async discover(){return fixtures;},
    async read(address){
      requests++;
      if (offline) throw new Error('Offline');
      return {...fixtures.find(item => item.address === address)!};
    },
    async power(){assert.fail('Device management never sends power commands');},
  });
  const {call, owner, member} = f;
  const device_ids = await enroll(f,'Office');
  const [id, sibling, survivor] = device_ids;
  const path = `${devices}/${id}`;
  const automations = '/api/v1/automations';
  const rule = (await call(automations, 201, 'POST', {device_ids, enabled:false, virtual_device_name:'Office switches'}, owner)).data;
  const dashboard = '/api/v1/dashboard';
  await call(dashboard, 200, 'PUT', {sections:[{id:'office', name:'Office',device_ids}]}, owner);
  const readDevices = async () => (await call(devices, 200, 'GET', undefined, owner)).data;
  offline = true;
  await call(path+'/refresh',503,'POST',undefined,member);
  const original = (await readDevices()).find((device: {id:string}) => device.id === id);
  await f.restart();
  const baselineRequests = requests;
  await call(`${path}/name`, 401, 'PUT', {name:'Reading lamp'});
  await call(`${path}/name`, 403, 'PUT', {name:'Reading lamp'}, member);
  await call(`${path}/name`, 422, 'PUT', {name:'  '}, owner);
  await call(`${path}/name`, 422, 'PUT', {name:'é'.repeat(61)}, owner);
  await call(`${path}/name`, 400, 'PUT', {name:'Reading lamp', on:true}, owner);
  const renamed = (await call(`${path}/name`, 200, 'PUT', {name:'  Reading lamp  '}, owner)).data;
  assert.deepEqual(renamed, {...original, name:'Reading lamp'});
  await f.restart();
  assert.deepEqual((await readDevices()).find((device: {id:string}) => device.id === id), renamed);
  await call(path, 401, 'DELETE');
  await call(path, 403, 'DELETE', undefined, member);
  await call(path, 405, 'GET', undefined, owner, {}, 'PATCH, DELETE');
  {
    using db = new DatabaseSync(f.dbPath);
    db.exec("CREATE TRIGGER reject_device_removal BEFORE DELETE ON records WHEN old.kind='device' BEGIN SELECT RAISE(ABORT,'fixture'); END");
    await call(path, 500, 'DELETE', undefined, owner);
    assert.ok(db.prepare("SELECT 1 FROM records WHERE kind='kasa-binding' AND id=?").get(id));
    assert.deepEqual((await call(automations, 200, 'GET', undefined, owner)).data, [rule]);
    assert.deepEqual((await call(dashboard, 200, 'GET', undefined, owner)).data.sections[0].device_ids, device_ids);
    db.exec('DROP TRIGGER reject_device_removal');
  }
  assert.deepEqual((await call(path, 200, 'DELETE', undefined, owner)).data, {id});
  await call(path, 404, 'DELETE', undefined, owner);
  await call(path, 404, 'PATCH', {on:true}, member);
  assert.deepEqual((await call(automations, 200, 'GET', undefined, owner)).data, [{...rule, device_ids:[sibling, survivor]}]);
  assert.deepEqual((await call(dashboard, 200, 'GET', undefined, owner)).data.sections[0].device_ids, [sibling,survivor]);
  await call(`${devices}/${sibling}`, 200, 'DELETE', undefined, owner);
  await f.restart();
  assert.deepEqual((await readDevices()).map((device: {id:string}) => device.id), [survivor]);
  assert.deepEqual((await call(automations, 200, 'GET', undefined, owner)).data, []);
  assert.equal(requests, baselineRequests, 'rename and removal work without contacting the devices');
  using db = new DatabaseSync(f.dbPath, {readOnly:true});
  assert.deepEqual(db.prepare("SELECT id FROM records WHERE kind='kasa-binding'").all().map(row => row.id), [survivor]);
});

test('Kasa readback preserves a concurrent rename and removal waits for an interactive refresh', async t => {
  const plug = {key:'rename-fixture', address:'192.168.23.3', name:'Original', kind:'switch' as const, model:'Fixture', on:false};
  const entered = latch(), release = latch();
  const f = await fixture(t, {
    async discover() { return [plug]; },
    async read(_address, key) {
      if (key && hold) { entered.release(); await release.ready; }
      return plug;
    },
    async power() { assert.fail('device management must not change power'); },
  });
  let hold = false;
  const {call, owner} = f;
  const discover = '/api/v1/integrations/kasa/discover', enroll = '/api/v1/integrations/kasa/import';
  const scan = (await call(discover, 200, 'POST', {}, owner)).data;
  const {id} = scan.devices[0];
  const selection = {scan_id:scan.scan_id, devices:[{id,room:'Office'}]};
  await call(enroll, 201, 'POST', selection, owner);
  hold = true;
  const path = `${devices}/${id}`;
  const metadata = `${path}/metadata`;
  const draft = {name:'\u00a0Study plug  ', room:'  Reading room  ', icon:'bulb'};
  await call(metadata, 401);
  await call(metadata, 401, 'PUT', draft);
  await call(metadata, 403, 'PUT', draft, f.member);
  await call(metadata, 405, 'POST', {}, owner, {}, 'GET, HEAD, PUT');
  const original = (await call(metadata, 200, 'GET', undefined, f.member)).data;
  assert.equal((await call(metadata, 200, 'HEAD', undefined, f.member)).data, undefined);
  for (const body of [{...draft, on:true}, {name:draft.name, room:draft.room}]) await call(metadata, 400, 'PUT', body, owner);
  for (const body of [{...draft, room:'é'.repeat(61)}, {...draft, room:'Study\u0085room'}, {...draft, room:'\ud800'}, {...draft, icon:'fan'}, {...draft, name:'   '}]) {
    await call(metadata, 422, 'PUT', body, owner);
  }
  const refreshing = call(`${path}/refresh`, 200, 'POST', undefined, owner);
  try {
    await Promise.race([entered.ready, refreshing.then(() => assert.fail('read completed without being held'))]);
    const updated = {...original, name:'Study plug', room:'Reading room', icon:'bulb'};
    assert.deepEqual((await call(metadata, 200, 'PUT', draft, owner)).data, updated);
    assert.deepEqual((await call(metadata, 200, 'GET', undefined, f.member)).data, updated);
    await call(`${path}/name`, 200, 'PUT', {name:'New name'}, owner);
    await call(path, 409, 'DELETE', undefined, owner);
  } finally { release.release(); }
  const refreshed = (await refreshing).data;
  assert.deepEqual({name:refreshed.name,room:refreshed.room,icon:refreshed.icon}, {name:'New name',room:'Reading room',icon:'bulb'});
  const unassigned = (await call(metadata, 200, 'PUT', {name:'New name',room:' \u00a0 ',icon:'default'}, owner)).data;
  assert.deepEqual(unassigned, {...refreshed, room:'Unassigned',icon:'default'});
  await call(path, 405, 'GET', undefined, owner, {}, 'PATCH, DELETE');
  assert.deepEqual((await call(path, 200, 'DELETE', undefined, owner)).data, {id});
  await call(enroll, 409, 'POST', selection, owner);
  const fresh = (await call(discover, 200, 'POST', {}, owner)).data;
  assert.equal(fresh.devices[0].added, false);
  await call(enroll, 201, 'POST', {...selection, scan_id:fresh.scan_id}, owner);
});

test('device history persists confirmed changes and outages through restart and removal', async t => {
  const first = {key:'history-first', address:'192.168.23.3', name:'First', kind:'switch' as const, model:'Fixture', on:false};
  const second = {...first, key:'history-second', address:'192.168.23.4', name:'Second'};
  let offline = false;
  const f = await fixture(t, {
    async discover() { return [first, second]; },
    async read(address) {
      if (address === first.address && offline) throw new Error('Fixture is offline');
      return address === first.address ? first : second;
    },
    async power(address, _key, on, beforeWrite) {
      const target = address === first.address ? first : second;
      await beforeWrite?.(target.on);
      target.on = on;
      return target;
    },
  });
  const {call, owner, member} = f;
  const scan = (await call('/api/v1/integrations/kasa/discover', 200, 'POST', {}, owner)).data;
  const [id, sibling] = scan.devices.map(({id}: {id:string}) => id);
  await call('/api/v1/integrations/kasa/import', 201, 'POST', {scan_id:scan.scan_id,devices:[id,sibling].map(id => ({id,room:'Office'}))}, owner);
  const path = `${devices}/${id}`, history = `${path}/history`;
  const readHistory = async (query = '') => (await call(history + query, 200, 'GET', undefined, member)).data;
  await call(history, 401);
  await call(history, 401, 'HEAD');
  await call(history, 405, 'POST', {}, owner, {}, 'GET, HEAD');
  assert.equal((await call(history, 200, 'HEAD', undefined, member)).data, undefined);
  for (const query of ['?days=2','?days=','?days=01','?days=1&days=7']) await call(history + query, 422, 'GET', undefined, member);
  const initial = await readHistory();
  assert.deepEqual(Object.keys(initial).sort(), ['events','from','id','initial','to','truncated']);
  assert.equal(initial.id, id);
  assert.equal(initial.initial, null);
  assert.equal(initial.truncated, false);
  assert.deepEqual(initial.events.map(({on}: {on:boolean|null}) => on), [false]);
  assert.equal(Date.parse(initial.to) - Date.parse(initial.from), 86_400_000);
  await call(`${path}/metadata`, 200, 'PUT', {name:'Desk light',room:'Library',icon:'bulb'}, owner);
  await call(`${path}/refresh`, 200, 'POST', undefined, member);
  await call(path, 200, 'PATCH', {on:true}, member);
  offline = true;
  await call(`${path}/refresh`, 503, 'POST', undefined, member);
  await call(`${path}/refresh`, 503, 'POST', undefined, member);
  offline = false;
  await call(`${path}/refresh`, 200, 'POST', undefined, member);
  const week = await readHistory('?days=7');
  assert.equal(Date.parse(week.to) - Date.parse(week.from), 7 * 86_400_000);
  assert.deepEqual(week.events.map(({on}: {on:boolean|null}) => on), [false,true,null,true]);
  const times: string[] = week.events.map(({at}: {at:string}) => at);
  assert.deepEqual(times, [...times].sort());
  for (const at of [week.from, week.to, ...times]) assert.equal(new Date(at).toISOString(), at);
  const siblingEvents = (await call(`${devices}/${sibling}/history`, 200, 'GET', undefined, member)).data.events;
  const beforeRestart = (await call(`${path}/metadata`, 200, 'GET', undefined, member)).data;
  await f.restart();
  const metadata = (await call(`${path}/metadata`, 200, 'GET', undefined, member)).data;
  assert.equal(metadata.reachable, false);
  assert.equal(metadata.last_seen_at, beforeRestart.last_seen_at);
  assert.deepEqual((await readHistory()).events, [...week.events, {at:beforeRestart.last_seen_at,on:null}]);
  await call(`${path}/refresh`, 200, 'POST', undefined, member);
  assert.deepEqual((await readHistory()).events.map(({on}: {on:boolean|null}) => on), [false,true,null,true,null,true]);
  assert.deepEqual({name:metadata.name, room:metadata.room, icon:metadata.icon}, {name:'Desk light',room:'Library',icon:'bulb'});
  await call(path, 200, 'DELETE', undefined, owner);
  await call(history, 404, 'GET', undefined, member);
  await call(`${path}/metadata`, 404, 'GET', undefined, member);
  const siblingAfterRestart = (await call(`${devices}/${sibling}/history`, 200, 'GET', undefined, member)).data.events;
  assert.deepEqual(siblingAfterRestart.slice(0, -1), siblingEvents);
  assert.equal(siblingAfterRestart.at(-1).on, null);
  const newScan = (await call('/api/v1/integrations/kasa/discover', 200, 'POST', {}, owner)).data;
  await call('/api/v1/integrations/kasa/import', 201, 'POST', {scan_id:newScan.scan_id,devices:[{id,room:'Office'}]}, owner);
  assert.deepEqual((await readHistory()).events.map(({on}: {on:boolean|null}) => on), [true], 're-enrollment cannot inherit old history');
});

test('grouped member power returns metadata saved while a peer is responding', {timeout:10_000}, async t => {
  const address = '192.168.23.3';
  const source = {key:'source', name:'Original', kind:'switch' as const, address, model:'Fixture', on:false};
  const peer = {...source, key:'peer', name:'Peer', address:'192.168.23.4'};
  const entered = latch(), release = latch();
  const f = await fixture(t, {
    async discover() { return [source, peer]; },
    async read(address) { return address === source.address ? source : peer; },
    async power(address, _key, on, beforeWrite) {
      const target = address === source.address ? source : peer;
      assert.ok(beforeWrite);
      await beforeWrite(target.on);
      if (target === peer) { entered.release(); await release.ready; }
      target.on = on;
      return target;
    },
  });
  const {call, owner, member} = f;
  const scan = (await call('/api/v1/integrations/kasa/discover', 200, 'POST', {}, owner)).data;
  const device_ids: string[] = scan.devices.map(({id}: {id:string}) => id);
  await call('/api/v1/integrations/kasa/import', 201, 'POST', {scan_id:scan.scan_id,devices:device_ids.map(id => ({id,room:'Office'}))}, owner);
  await call('/api/v1/automations', 201, 'POST', {device_ids, enabled:true, virtual_device_name:null}, owner);
  const path = `${devices}/${device_ids[0]}`;
  const powering = call(path, 200, 'PATCH', {on:true}, member);
  try {
    await Promise.race([entered.ready, powering.then(() => assert.fail('peer power was not held'))]);
    await call(`${path}/metadata`, 200, 'PUT', {name:'New name',room:'Den',icon:'plug'}, owner);
    await call(path, 409, 'DELETE', undefined, owner);
    source.on = false;
    assert.equal((await call(`${path}/refresh`, 200, 'POST', undefined, member)).data.on, false);
  } finally { release.release(); }
  const {data} = await powering;
  assert.equal(data.name, 'New name');
  assert.equal(data.room, 'Den');
  assert.equal(data.icon, 'plug');
  assert.equal(data.on, true);
});

test('virtual controls serialize Kasa outlets on one host and never report partial power as confirmed', async t => {
  const address = '192.168.23.3';
  const outlets = [1,2,3].map(outlet => ({key:`outlet-${outlet}`, parentKey:'parent', outlet, address, kind:'switch' as const, model:'Fixture', name:`Outlet ${outlet}`, on:false}));
  const writes: number[] = [];
  let isolatedFailure = false;
  const f = await fixture(t, {
    async discover() { return outlets; },
    async read(host,key) {
      assert.equal(host,address);
      return {...outlets.find(outlet => outlet.key === key)!};
    },
    async power(host,key,on) {
      assert.equal(host,address);
      const target = outlets.find(outlet => outlet.key === key)!;
      writes.push(target.outlet);
      if (isolatedFailure && target.outlet === 2) throw new Error('Unconfirmed');
      target.on = on;
      return {...target};
    },
  });
  const {call, owner, member} = f;
  const scan = (await call('/api/v1/integrations/kasa/discover', 200, 'POST', {}, owner)).data;
  const device_ids = scan.devices.map(({id}:{id:string}) => id);
  await call('/api/v1/integrations/kasa/import', 201, 'POST', {scan_id:scan.scan_id,devices:device_ids.map((id:string) => ({id,room:'Test'}))}, owner);
  const rule = (await call('/api/v1/automations', 201, 'POST', {device_ids,enabled:true,virtual_device_name:'All outlets'}, owner)).data;
  await call(`${devices}/${rule.virtual_device_id}`, 200, 'PATCH', {on:true}, member);
  assert.deepEqual(writes,[1,2,3]);
  isolatedFailure = true;
  await call(`${devices}/${rule.virtual_device_id}`, 503, 'PATCH', {on:false}, member);
  const list = (await call(devices, 200, 'GET', undefined, member)).data;
  assert.deepEqual(outlets.map(outlet => outlet.on),[false,true,false]);
  const group = list.find(({id}:{id:string}) => id === rule.virtual_device_id);
  assert.equal(group.on,undefined);
  assert.equal(group.reachable,false);
});

test('a failed Kasa refresh breaks the sync baseline even if the next poll succeeds', async t => {
  const fixtures = [1,2].map(outlet => ({key:`refresh-${outlet}`, address:`192.168.25.${outlet}`, kind:'switch' as const, model:'Fixture', name:`Switch ${outlet}`, on:false}));
  let failRead = false;
  const writes: string[] = [];
  const at = (address:string) => fixtures.find(device => device.address === address)!;
  const f = await fixture(t, {
    async discover() { return fixtures; },
    async readAll(address) { return [{...at(address)}]; },
    async read(address) {
      if (address === fixtures[0].address && failRead) throw new Error('Device unavailable');
      return {...at(address)};
    },
    async power(address,_key,on,beforeWrite) {
      const device = at(address);
      await beforeWrite?.(device.on);
      writes.push(device.key);
      device.on = on;
      return {...device};
    },
  });
  const {call, owner, member} = f;
  const scan = (await call('/api/v1/integrations/kasa/discover', 200, 'POST', {}, owner)).data;
  const device_ids = scan.devices.map(({id}:{id:string}) => id);
  await call('/api/v1/integrations/kasa/import', 201, 'POST', {scan_id:scan.scan_id,devices:device_ids.map((id:string) => ({id,room:'Test'}))}, owner);
  const rule = (await call('/api/v1/automations', 201, 'POST', {device_ids,enabled:true,virtual_device_name:'Local switches'}, owner)).data;
  const confirmed = (await call(`${devices}/${rule.virtual_device_id}`, 200, 'PATCH', {on:false}, member)).data;
  writes.length = 0;
  failRead = true;
  await call(`${devices}/${device_ids[0]}/refresh`, 503, 'POST', undefined, member);
  fixtures[0].on = true;
  failRead = false;
  let latest;
  for (let attempt = 0; attempt < 80; attempt++) {
    latest = (await call(devices, 200, 'GET', undefined, member)).data.find(({id}:{id:string}) => id === rule.virtual_device_id);
    if (latest.reachable && latest.last_seen_at !== confirmed.last_seen_at) break;
    await new Promise(resolve => setTimeout(resolve,100));
  }
  assert.equal(latest?.reachable,true);
  assert.notEqual(latest.last_seen_at,confirmed.last_seen_at);
  assert.deepEqual(writes,[],'the first recovery sample must not write to a peer');
  assert.equal(latest.on,undefined,'the healthy group is still mixed');
});

test('a paused group cannot be enabled across an in-flight standalone power command', async t => {
  const entered = latch(), release = latch();
  const fixtures = [1,2].map(outlet => ({key:`standalone-${outlet}`, address:`192.168.24.${outlet}`, kind:'switch' as const, model:'Fixture', name:`Switch ${outlet}`, on:false}));
  const f = await fixture(t, {
    async discover() { return fixtures; },
    async read(address) { return {...fixtures.find(device => device.address === address)!}; },
    async power(address, _key, on, check) {
      entered.release();
      await release.ready;
      await check?.(false);
      return {...fixtures.find(device => device.address === address)!,on};
    },
  });
  const {call, owner, member} = f;
  const scan = (await call('/api/v1/integrations/kasa/discover', 200, 'POST', {}, owner)).data;
  const device_ids = scan.devices.map(({id}:{id:string}) => id);
  await call('/api/v1/integrations/kasa/import', 201, 'POST', {scan_id:scan.scan_id,devices:device_ids.map((id:string) => ({id,room:'Test'}))}, owner);
  const draft = {device_ids, enabled:false, virtual_device_name:null};
  const rule = (await call('/api/v1/automations', 201, 'POST', draft, owner)).data;
  const pending = call(`${devices}/${device_ids[0]}`, 200, 'PATCH', {on:true}, member);
  try {
    await entered.ready;
    await call(`/api/v1/automations/${rule.id}`, 409, 'PUT', {...draft,enabled:true}, owner);
  } finally {
    release.release();
    await pending;
  }
  await call(`/api/v1/automations/${rule.id}`, 200, 'PUT', {...draft,enabled:true}, owner);
});

test('Kasa history starts empty on upgrade, keeps an older baseline, and bounds long timelines', async t => {
  const plug = {key:'history-upgrade', address:'192.168.23.3', name:'Old device', model:'Fixture', kind:'switch' as const, on:false};
  const f = await fixture(t, {
    async discover(){return [plug];},
    async read(){return {...plug};},
    async power(){assert.fail('History reads and metadata edits must not send commands');},
  });
  const [id] = await enroll(f,'Hall');
  const {call, owner, member} = f;
  const path = `${devices}/${id}`;
  const read = async (days = 7) => (await call(`${path}/history?days=${days}`, 200, 'GET', undefined, member)).data;
  {
    using db = new DatabaseSync(f.dbPath);
    db.exec('DROP TRIGGER discard_device_history; DROP TABLE device_state_history');
  }
  await f.restart();
  await call(`${path}/metadata`, 200, 'PUT', {name:'Old device',room:'Hall',icon:'switch'}, owner);
  assert.deepEqual((await read()).events, []);
  assert.equal((await read()).initial, null);
  await call(devices, 201, 'POST', {id:'mock',name:'Mock',provider:'kasa',kind:'switch'}, owner);
  await call(`${devices}/mock/history`, 404, 'GET', undefined, member);
  await call(`${devices}/mock/metadata`, 404, 'PUT', {name:'Mock',room:'Hall',icon:'switch'}, owner);
  await call(`${devices}/mock`, 200, 'PATCH', {on:true}, member);
  const lastObservation = (await call(`${path}/refresh`, 200, 'POST', undefined, member)).data.last_seen_at;
  assert.deepEqual((await read()).events.map(({on}: {on:boolean|null}) => on), [false]);

  const now = Date.now(), day = 86_400_000;
  const anchor = now - 9 * day, withinWeek = now - 6 * day;
  {
    using db = new DatabaseSync(f.dbPath);
    db.prepare('DELETE FROM device_state_history WHERE device_id=?').run(id);
    const seed = db.prepare('INSERT INTO device_state_history(device_id, at_ms, state) VALUES(?,?,?)');
    seed.run(id, now - 10 * day, 0);
    seed.run(id, anchor, 1);
    seed.run(id, withinWeek, 0);
  }
  await f.restart();
  const week = await read();
  assert.equal(week.initial, true);
  const gap = {at:lastObservation, on:null};
  assert.deepEqual(week.events, [{at:new Date(withinWeek).toISOString(),on:false}, gap]);
  const dayResult = await read(1);
  assert.equal(dayResult.initial, false);
  assert.deepEqual(dayResult.events, [gap]);
  const events = Array.from({length:1026}, (_, index) => ({at:now-60_000+Math.floor(index/2), on:index%2===0}));
  {
    using db = new DatabaseSync(f.dbPath);
    assert.deepEqual(db.prepare('SELECT at_ms FROM device_state_history WHERE device_id=? ORDER BY at_ms').all(id).map(row => row.at_ms), [anchor, withinWeek, Date.parse(lastObservation)]);
    const seed = db.prepare('INSERT INTO device_state_history(device_id, at_ms, state) VALUES(?,?,?)');
    db.exec('BEGIN');
    for (const {at,on} of events) seed.run(id, at, Number(on));
    db.exec('COMMIT');
  }
  const capped = await read(1);
  assert.equal(capped.initial, null);
  assert.equal(capped.truncated, true);
  assert.deepEqual(capped.events, [...events.slice(3).map(({at,on}) => ({at:new Date(at).toISOString(),on})), gap]);
});
