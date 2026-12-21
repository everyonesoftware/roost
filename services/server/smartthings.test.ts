import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { startServer } from './main.js';
import type { KasaAdapter } from './kasa.js';

const base = '/api/v1/integrations/smartthings';
const connection = `${base}/connection`;
const devices = '/api/v1/devices';
const password = 'disposable SmartThings test password';
const fixtureToken = 'only-a-synthetic-smartthings-test-token';
const credentials = (username: string) => ({username, password});
const plug = '1b2feeab-1cbd-4b31-a47a-9977dfcbf914';
const second = '072ce776-4626-4b99-b8da-a823f94c7e75';
const leaf = (deviceId: string, label = 'Desk plug', component = 'main') => ({deviceId, label, name:'Fixture', deviceTypeName:'Test Plug', components:[{id:component, capabilities:[{id:'switch', version:1}]}]});
function latch() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return {ready, release};
}

async function fixture(t: TestContext, smartThingsFetch: typeof fetch, kasaAdapter?: KasaAdapter) {
  const scratch = process.env.ROOST_TEST_TMP ?? resolve('.test-data');
  mkdirSync(scratch, {recursive: true, mode: 0o700});
  const dir = mkdtempSync(join(scratch, 'smartthings-'));
  const dbPath = join(dir, 'private', 'roost.sqlite');
  const options = {dbPath, port: 0, smartThingsFetch, kasaAdapter};
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  t.after(async () => { await server?.close(); rmSync(dir, {recursive: true, force: true}); });
  server = await startServer(options);
  const call = async (route: string, status: number, method = 'GET', body?: unknown, session?: string, extra: Record<string, string> = {}) => {
    const content = body === undefined ? undefined : JSON.stringify(body);
    const headers = {...(content && {'Content-Type':'application/json','Content-Length':String(Buffer.byteLength(content))}),
      ...(session && {Authorization:`Bearer ${session}`}), ...extra};
    const result = await new Promise<{status: number; text: string; session?: string}>( (done, reject) => {
      const req = request(`${server!.url}${route}`, {method, headers, signal: AbortSignal.timeout(9500)}, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => done({status: res.statusCode!, text: Buffer.concat(chunks).toString(), session: res.headers['x-roost-session'] as string | undefined}));
      });
      req.on('error', reject);
      req.end(content);
    });
    assert.equal(result.text.includes(fixtureToken), false, 'PAT must never appear in the response');
    assert.equal(result.status, status, `${method} ${route}: ${result.text}`);
    return {data: result.text ? JSON.parse(result.text) : undefined, session: result.session};
  };
  const owner = (await call('/api/v1/auth/setup', 201, 'POST', credentials('owner'))).session!;
  await call('/api/v1/accounts', 201, 'POST', credentials('member'), owner);
  const member = (await call('/api/v1/auth/sign-in', 200, 'POST', credentials('member'))).session!;
  return {call, owner, member, dbPath, get origin() { return server!.url; }, async restart() {
    await server!.close(); server = undefined; server = await startServer(options);
  }};
}

test('sync groups persist, mirror physical and virtual changes, and can be paused by the owner', async t => {
  const state = new Map([[plug, false], [second, false]]);
  const writes: string[] = [];
  const f = await fixture(t, async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/v1/devices') return Response.json({items:[leaf(plug), leaf(second, 'Hall switch')]});
    const id = url.pathname.split('/')[3];
    assert.ok(state.has(id));
    if (url.pathname.endsWith('/commands')) {
      const on = JSON.parse(String(init?.body)).commands[0].command === 'on';
      state.set(id, on);
      writes.push(`${id}:${on}`);
      return Response.json({results:[{status:'ACCEPTED'}]});
    }
    if (url.pathname.endsWith('/status')) return Response.json({switch:{value:state.get(id) ? 'on' : 'off', timestamp:new Date().toISOString()}});
    return Response.json(leaf(id));
  });
  const {call, owner, member} = f;
  const automations = '/api/v1/automations';
  await call(automations, 401);
  await call(automations, 403, 'POST', {}, member);
  await call(automations, 200, 'GET', undefined, member);
  await call(connection, 200, 'POST', {token:fixtureToken}, owner);
  const scan = (await call(`${base}/discover`, 200, 'POST', {}, owner)).data;
  const device_ids = scan.devices.map(({id}: {id:string}) => id);
  await call(`${base}/import`, 201, 'POST', {scan_id:scan.scan_id,devices:device_ids.map((id:string) => ({id,room:'Test'}))}, owner);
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
  for (let attempt = 0; attempt < 96 && !state.get(second); attempt++) await new Promise(resolve => setTimeout(resolve, 250));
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
});

test('virtual controls serialize Kasa outlets on one host and never report partial power as confirmed', async t => {
  const address = '192.168.23.3';
  const outlets = [1,2,3].map(outlet => ({key:`outlet-${outlet}`, parentKey:'parent', outlet, address, kind:'switch' as const, model:'Fixture', name:`Outlet ${outlet}`, on:false}));
  const writes: number[] = [];
  let isolatedFailure = false;
  const f = await fixture(t, async () => { throw Error('Unexpected cloud call'); }, {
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
  const f = await fixture(t, async () => { throw new Error('Unexpected cloud call'); }, {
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
  const f = await fixture(t, async () => { throw new Error('Unexpected cloud call'); }, {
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

test('a SmartThings rate limit stops further requests with the same connection', async t => {
  let requests = 0;
  let throttle = false;
  const {call, owner} = await fixture(t, async () => {
    requests++;
    return throttle ? new Response(null, {status:429, headers:{'X-RateLimit-Reset':'60000'}}) : Response.json({items:[]});
  });
  await call(connection, 200, 'POST', {token:fixtureToken}, owner);
  throttle = true;
  const first = await call(`${base}/discover`, 503, 'POST', {}, owner);
  const second = await call(`${base}/discover`, 503, 'POST', {}, owner);
  assert.match(first.data.error, /rate limited/);
  assert.deepEqual(second.data, first.data);
  assert.equal(requests, 2, 'second scan must not contact a throttled provider');
});

test('SmartThings connection is owner-only and the validated PAT is process-local', async t => {
  let hits = 0;
  let rejected = false;
  const f = await fixture(t, async (url, init) => {
    hits++;
    assert.equal(String(url), 'https://api.smartthings.com/v1/devices?capability=switch');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${fixtureToken}`);
    return rejected ? Response.json({unsafe: fixtureToken}, {status: 401}) : Response.json({items: []});
  });
  const {call, owner, member} = f;
  const token = {token: fixtureToken};
  const local = () => ({Origin:f.origin});
  await call(connection, 401, 'POST', token, undefined, local());
  await call(connection, 403, 'GET', undefined, member);
  await call(connection, 403, 'POST', token, member, local());
  await call(connection, 403, 'DELETE', undefined, member);
  assert.equal(hits, 0);
  assert.deepEqual((await call(connection, 200, 'GET', undefined, owner)).data, {connected: false});
  assert.deepEqual((await call(connection, 200, 'POST', token, owner, local())).data, {connected: true});
  assert.deepEqual((await call(connection, 200, 'GET', undefined, owner)).data, {connected: true});
  assert.deepEqual((await call(connection, 200, 'DELETE', undefined, owner)).data, {connected: false});
  rejected = true;
  await call(connection, 422, 'POST', token, owner, local());
  assert.equal(hits, 2);
  assert.deepEqual((await call(connection, 200, 'GET', undefined, owner)).data, {connected: false});
  rejected = false;
  await call(connection, 200, 'POST', token, owner, local());
  await f.restart();
  assert.deepEqual((await call(connection, 200, 'GET', undefined, owner)).data, {connected: false});
  assert.equal(readFileSync(f.dbPath).includes(fixtureToken), false);
});

test('SmartThings owner selects one verified main switch from a fresh scan and persists only that binding', async t => {
  const list = '/v1/devices?capability=switch';
  let identity = leaf(plug);
  let writes = 0;
  const f = await fixture(t, async (url, init) => {
    assert.equal(init?.redirect, 'error');
    const target = new URL(String(url));
    assert.equal(target.origin, 'https://api.smartthings.com');
    if (init?.method !== 'GET') writes++;
    if (target.pathname+target.search === list) return Response.json({items:[leaf(plug), leaf('not-a-uuid'), leaf(second, 'Child only', 'outlet1'), leaf('b6ef8e3d-0728-46ef-92a4-ee86726a7707', fixtureToken)]});
    if (target.pathname === `/v1/devices/${plug}`) return Response.json(identity);
    if (target.pathname === `/v1/devices/${plug}/components/main/capabilities/switch/status`) return Response.json({switch:{value:'off'}});
    throw Error('Unexpected fixture URL');
  });
  const {call, owner, member} = f;
  const discover = `${base}/discover`, enroll = `${base}/import`;
  await call(discover, 401, 'POST', {});
  await call(discover, 403, 'POST', {}, member);
  await call(discover, 503, 'POST', {}, owner);
  await call(connection, 200, 'POST', {token:fixtureToken}, owner);
  await call(discover, 400, 'POST', {address:'12.34.56.78'}, owner);
  const scan = (await call(discover, 200, 'POST', {}, owner)).data;
  assert.deepEqual(scan.devices.map((device: {name:string}) => device.name), ['Desk plug']);
  const {id} = scan.devices[0];
  assert.deepEqual(scan.devices[0], {id, name:'Desk plug', model:'Test Plug', kind:'switch', added:false});
  assert.equal(scan.expires_in_seconds, 120);
  assert.match(id, /^smartthings\.[0-9a-f]{32}$/);
  const fresh = (await call(discover, 200, 'POST', {}, owner)).data;
  const selected = {scan_id:fresh.scan_id, devices:[{id, room:' Office '}]};
  await call(enroll, 403, 'POST', selected, member);
  await call(enroll, 409, 'POST', {...selected, scan_id:scan.scan_id}, owner);
  identity = leaf(second);
  await call(enroll, 503, 'POST', selected, owner);
  assert.deepEqual((await call(devices, 200, 'GET', undefined, member)).data, []);
  identity = leaf(plug);
  const result = (await call(enroll, 201, 'POST', selected, owner)).data.devices[0];
  assert.deepEqual(result, {id, name:'Desk plug', model:'Test Plug', kind:'switch', provider:'smartthings', room:'Office', simulated:false, on:false, reachable:true,last_seen_at:result.last_seen_at});
  assert.equal(isNaN(Date.parse(result.last_seen_at)), false);
  await call(devices, 422, 'POST', {id,name:'Duplicate',provider:'kasa',kind:'switch'}, member);
  await call('/api/v1/scenes/evening', 422, 'PUT', {name:'Evening', actions:[{device_id:id,on:true}]}, member);
  await call(enroll, 409, 'POST', selected, owner);
  assert.equal(writes, 0);
  await f.restart();
  assert.deepEqual((await call(devices, 200, 'GET', undefined, member)).data, [result]);
  assert.equal(readFileSync(f.dbPath).includes(fixtureToken), false);
});

async function enrollPlug(f: Awaited<ReturnType<typeof fixture>>) {
  const {call, owner} = f;
  await call(connection, 200, 'POST', {token:fixtureToken}, owner);
  const scan = (await call(`${base}/discover`, 200, 'POST', {}, owner)).data;
  const body = {scan_id:scan.scan_id, devices:[{id:scan.devices[0].id,room:'Desk'}]};
  return (await call(`${base}/import`, 201, 'POST', body, owner)).data.devices[0];
}

test('SmartThings member control verifies exact identity, sends once, and saves only fresh reported state', async t => {
  const identityPath = `https://api.smartthings.com/v1/devices/${plug}`;
  const reads: string[] = [];
  const commandBodies: unknown[] = [];
  let identity = plug, status = 'off', samples: string[] = [], stale = false;
  const f = await fixture(t, async (url, init) => {
    const target = String(url);
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${fixtureToken}`);
    if (target === 'https://api.smartthings.com/v1/devices?capability=switch') return Response.json({items:[leaf(plug)]});
    if (target === identityPath) { reads.push('identity'); return Response.json(leaf(identity)); }
    if (target === `${identityPath}/commands`) {
      reads.push('command');
      assert.equal(init?.method, 'POST');
      commandBodies.push(JSON.parse(String(init?.body)));
      return Response.json({results:[{id:'fixture-execution',status:'ACCEPTED'}]});
    }
    if (target === `${identityPath}/components/main/capabilities/switch/status`) {
      reads.push('status');
      return Response.json({switch:{value:samples.shift() ?? status,timestamp:stale?'2020-01-01T00:00:00.000Z':new Date().toISOString()}});
    }
    throw Error('Unexpected fixture URL');
  });
  const {call, owner, member} = f;
  const initial = await enrollPlug(f);
  const path = `${devices}/${initial.id}`;
  reads.length = 0;
  await call(path, 401, 'PATCH', {on:true});
  await call(path, 400, 'PATCH', {brightness:50}, member);
  identity = second;
  await call(path, 503, 'PATCH', {on:true}, member);
  assert.deepEqual(reads.splice(0), ['identity']);
  identity = plug;
  samples = ['off','on'];
  const on = (await call(path, 200, 'PATCH', {on:true}, member)).data;
  assert.equal(on.on, true);
  assert.deepEqual(reads.splice(0), ['identity','command','status','status']);
  assert.deepEqual(commandBodies, [{commands:[{component:'main',capability:'switch',command:'on',arguments:[]}]}]);
  status = 'on';
  await call(path, 503, 'PATCH', {on:false}, member);
  assert.equal(commandBodies.length, 2);
  assert.equal(reads.filter(read => read === 'command').length, 1);
  assert.equal(reads.filter(read => read === 'status').length, 5);
  assert.deepEqual((await call(devices, 200, 'GET', undefined, owner)).data, [on]);
  status = 'off';
  assert.equal((await call(`${path}/refresh`, 200, 'POST', undefined, member)).data.on, false);
  const before = (await call(devices, 200, 'GET', undefined, owner)).data;
  status = 'on';
  stale = true;
  await call(path, 503, 'PATCH', {on:true}, member);
  assert.equal(commandBodies.length, 3);
  assert.deepEqual((await call(devices, 200, 'GET', undefined, owner)).data, before);
});

test('SmartThings rechecks session and connection generation before acting or saving', async t => {
  const identityPath = `https://api.smartthings.com/v1/devices/${plug}`;
  let holdIdentity: {entered: ReturnType<typeof latch>; finish: ReturnType<typeof latch>} | undefined;
  let holdStatus: typeof holdIdentity;
  let commands = 0;
  const f = await fixture(t, async (url) => {
    const target = String(url);
    if (target === 'https://api.smartthings.com/v1/devices?capability=switch') return Response.json({items:[leaf(plug)]});
    if (target === identityPath) {
      const hold = holdIdentity;
      if (hold) { hold.entered.release(); await hold.finish.ready; }
      return Response.json(leaf(plug));
    }
    if (target === `${identityPath}/commands`) {
      commands++;
      return Response.json({results:[{id:'fixture-execution',status:'ACCEPTED'}]});
    }
    if (target === `${identityPath}/components/main/capabilities/switch/status`) {
      const hold = holdStatus;
      if (hold) { hold.entered.release(); await hold.finish.ready; }
      return Response.json({switch:{value:hold ? 'on' : 'off'}});
    }
    throw Error('Unexpected fixture URL');
  });
  const {call, owner, member} = f;
  const initial = await enrollPlug(f);
  const path = `${devices}/${initial.id}`;
  holdIdentity = {entered:latch(), finish:latch()};
  const revoked = call(path, 401, 'PATCH', {on:true}, member);
  try {
    await Promise.race([holdIdentity.entered.ready, revoked]);
    await call('/api/v1/auth/sign-out', 204, 'POST', undefined, member);
  } finally { holdIdentity.finish.release(); }
  await revoked;
  holdIdentity = undefined;
  assert.equal(commands, 0);
  holdStatus = {entered:latch(), finish:latch()};
  const stale = call(path, 409, 'PATCH', {on:true}, owner);
  try {
    await Promise.race([holdStatus.entered.ready, stale]);
    assert.deepEqual((await call(devices, 200, 'GET', undefined, owner)).data, [initial]);
    await call(connection, 200, 'DELETE', undefined, owner);
    await call(connection, 200, 'POST', {token:fixtureToken}, owner);
  } finally { holdStatus.finish.release(); }
  await stale;
  assert.equal(commands, 1);
  assert.deepEqual((await call(devices, 200, 'GET', undefined, owner)).data, [initial]);
});

test('SmartThings PAT provisioning uses the accepted origin, not forwarded headers', async t => {
  let requests = 0;
  const f = await fixture(t, async () => { requests++; return Response.json({items:[]}); });
  const {call, owner} = f;
  const http = 'http://private.invalid:8118', https = 'https://secure.invalid:8118';
  const loopbackProxy = `http://localhost:${new URL(f.origin).port === '80' ? '8118' : '80'}`;
  for (const url of [http, https, loopbackProxy]) {
    await call('/api/v1/settings/allowed-urls', 200, 'POST', {url}, owner, {Origin:f.origin});
  }
  for (const url of [http, loopbackProxy]) {
    await call(connection, 403, 'POST', {token:fixtureToken}, owner, {Host:new URL(url).host, Origin:url, 'X-Forwarded-Proto':'https','X-Forwarded-Host':new URL(https).host});
  }
  await call(connection, 403, 'POST', {token:fixtureToken}, owner, {Host:new URL(https).host, Origin:http});
  assert.equal(requests, 0);
  await call(connection, 200, 'POST', {token:fixtureToken}, owner, {Host:new URL(https).host, Origin:https});
  assert.equal(requests, 1);
});

test('SmartThings rejects untrusted continuations, disallows redirects, and forgets a denied credential', async t => {
  const inventory = 'https://api.smartthings.com/v1/devices?capability=switch';
  const next = `${inventory}&page=2`;
  const contacts: string[] = [];
  let reply: Response;
  const f = await fixture(t, async (url, init) => {
    contacts.push(String(url));
    assert.equal(init?.redirect, 'error');
    if (url === inventory) return reply;
    if (url === next) return Response.json({items:[leaf(plug)]});
    throw Error('Unexpected fixture URL');
  });
  const {call, owner} = f;
  reply = Response.redirect('https://other.invalid/');
  await call(connection, 503, 'POST', {token:fixtureToken}, owner);
  assert.deepEqual(contacts.splice(0), [inventory]);
  reply = Response.json({items:[]});
  await call(connection, 200, 'POST', {token:fixtureToken}, owner);
  reply = Response.json({items:[], _links:{next:{href:'https://other.invalid/v1/devices'}}});
  await call(`${base}/discover`, 503, 'POST', {}, owner);
  assert.deepEqual(contacts.splice(0), [inventory, inventory]);
  reply = Response.json({items:[], _links:{next:{href:next}}});
  const scan = (await call(`${base}/discover`, 200, 'POST', {}, owner)).data;
  assert.equal(scan.devices[0].name, 'Desk plug');
  assert.deepEqual(contacts.splice(0), [inventory, next]);
  reply = Response.json({unsafe:fixtureToken}, {status:401});
  await call(`${base}/discover`, 503, 'POST', {}, owner);
  assert.deepEqual((await call(connection, 200, 'GET', undefined, owner)).data, {connected:false});
  await call(`${base}/discover`, 503, 'POST', {}, owner);
  assert.deepEqual(contacts, [inventory]);
});

test('SmartThings bounds a stalled or oversized cloud body without installing the token', async t => {
  let cancelled = 0, signal: AbortSignal | null | undefined;
  let oversized = false;
  const f = await fixture(t, async (_url, init) => {
    signal = init?.signal;
    return new Response(new ReadableStream({
      start(controller) { if (oversized) controller.enqueue(new Uint8Array(1024*1024 + 1)); },
      cancel() { cancelled++; },
    }));
  });
  await f.call(connection, 503, 'POST', {token:fixtureToken}, f.owner);
  assert.equal(signal?.aborted, true);
  assert.equal(cancelled, 1);
  oversized = true;
  await f.call(connection, 503, 'POST', {token:fixtureToken}, f.owner);
  assert.equal(cancelled, 2);
  assert.deepEqual((await f.call(connection, 200, 'GET', undefined, f.owner)).data, {connected:false});
});

test('SmartThings disconnect cancels an in-flight PAT validation', async t => {
  const entered = latch(), finish = latch();
  let signal: AbortSignal | null | undefined;
  const f = await fixture(t, async (_url, init) => {
    signal = init?.signal;
    entered.release();
    await finish.ready;
    return Response.json({items:[]});
  });
  const pending = f.call(connection, 409, 'POST', {token:fixtureToken}, f.owner);
  try {
    await Promise.race([entered.ready, pending]);
    await f.call(connection, 200, 'DELETE', undefined, f.owner);
    await pending;
    assert.equal(signal?.aborted, true);
  } finally { finish.release(); }
  assert.deepEqual((await f.call(connection, 200, 'GET', undefined, f.owner)).data, {connected:false});
});
