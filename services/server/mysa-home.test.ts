import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { startServer } from './main.js';
import type { MysaAdapter } from './mysa.js';

const password = 'disposable fixture account password';
const endpoint = {address:'192.168.68.69',port:57959,id:'C2:AA:BB:CC:DD:EE',featureFlags:0};
const candidate = {endpoint,name:'Mysa-7d366c',model:'Mysa-1234',availableToPair:true};
const other = {...candidate, endpoint:{...endpoint,id:'C2:AA:BB:CC:DD:EF',address:'192.168.68.70'},name:'Mysa-C2AABBCCDDEF'};

async function eventually(predicate: () => Promise<boolean>) {
  for (let i=0;i<60;i++) { if (await predicate()) return; await delay(25); }
  assert.fail('Expected Mysa observation did not arrive');
}

test('Mysa enrollment is owner-only, persists separately from telemetry, and unpairs only after confirmation', async t => {
  const dir = await mkdtemp(join(tmpdir(),'roost-mysa-api-'));
  const dbPath = join(dir,'private','roost.sqlite');
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  t.after(async()=>{ await server?.close(); await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100}); });
  let discoveries=0, pairs=0, removals=0, failedReads=0, offline=false, temperature=19.5;
  const pairing = {key:'fixture-admin-key'};
  const adapter:MysaAdapter = {
    async discover() { return ++discoveries % 2 ? [candidate,other] : [other,candidate]; },
    async verify(pick) { return pick; },
    async pair(target,code) { assert.deepEqual(target,endpoint); assert.equal(code,'135-79-246'); pairs++; return pairing; },
    async read(target,keys) {
      assert.deepEqual(target,endpoint); assert.deepEqual(keys,pairing);
      if (offline) { failedReads++; throw new Error('offline'); }
      return {temperatureC:temperature,humidityPercent:42,setpointC:22,currentMode:'heat',targetMode:'off',model:'BB-V1-0'};
    },
    async unpair(target,keys) { assert.deepEqual(target,endpoint); assert.deepEqual(keys,pairing); removals++; if (offline) throw new Error('offline'); },
  };
  const start = () => startServer({dbPath,port:0,mysaAdapter:adapter,mysaPollMs:30});
  server = await start();
  const request = (path:string, method = 'GET', token?:string, body?:unknown, origin = true) => fetch(`${server!.url}/api/v1/${path}`,{
    method,headers:{...(token && {Authorization:`Bearer ${token}`}),...(origin && {Origin:server!.url}),...(body!==undefined && {'Content-Type':'application/json'})},
    ...(body!==undefined && {body:JSON.stringify(body)}),
  });
  const setup = await request('auth/setup','POST',undefined,{username:'mysa-owner',password});
  assert.equal(setup.status,201);
  let token = setup.headers.get('X-Roost-Session')!;
  assert.equal((await request('accounts','POST',token,{username:'mysa-member',password})).status,201);
  const member = (await request('auth/sign-in','POST',undefined,{username:'mysa-member',password})).headers.get('X-Roost-Session')!;
  assert.equal((await request('integrations/mysa/discover','POST',undefined,{})).status,401);
  assert.equal((await request('integrations/mysa/discover','POST',member,{})).status,403);
  assert.equal(discoveries,0);
  const scan = async (origin = true) => {
    const response = await request('integrations/mysa/discover','POST',token,{},origin);
    assert.equal(response.status,200);
    const text = await response.text();
    assert.doesNotMatch(text,/C2:AA|C2AABBCC|57959/);
    if (!origin) assert.doesNotMatch(text,/192\.168\.68/);
    return JSON.parse(text);
  };
  const old = await scan(false), fresh = await scan();
  assert.equal(fresh.devices.length,2);
  assert.deepEqual(fresh.devices.map(({name,model,local_ip}:Record<string,string>)=>({name,model,local_ip})),[
    {name:'Mysa thermostat',model:'Mysa-1234',local_ip:other.endpoint.address},
    {name:'Mysa-7d366c',model:'Mysa-1234',local_ip:endpoint.address},
  ]);
  assert.deepEqual(old.devices.map(({id,name}:Record<string,string>)=>[id,name]),fresh.devices.toReversed().map(({id,name}:Record<string,string>)=>[id,name]));
  const id = fresh.devices[1].id;
  const body = {scan_id:fresh.scan_id,devices:[{id,pin:'135-79-246',room:'Unassigned',name:' Office Mysa '}]};
  assert.equal((await request('integrations/mysa/import','POST',token,{...body,devices:[{...body.devices[0],name:'é'.repeat(61)}]})).status,422);
  assert.equal((await request('integrations/mysa/import','POST',token,{...body,scan_id:old.scan_id})).status,409);
  assert.equal((await request('integrations/mysa/import','POST',token,body,false)).status,403);
  assert.equal(pairs,0);
  const response = await request('integrations/mysa/import','POST',token,body);
  assert.equal(response.status,201);
  assert.doesNotMatch(await response.text(),/135-79-246|fixture-admin-key|192\.168\.68|C2:AA/);
  assert.equal(pairs,1);
  const devices = async () => (await request('devices','GET',token)).json();
  await eventually(async()=> (await devices())[0]?.temperature_c===19.5);
  assert.equal((await devices()).length,1);
  assert.equal((await devices())[0].name,'Office Mysa');
  assert.equal((await devices())[0].model,'Mysa-1234');
  assert.equal((await devices())[0].reported_model,'BB-V1-0');
  assert.equal((await devices())[0].setpoint_c,22);
  assert.equal((await devices())[0].target_mode,'off');
  const next = await scan();
  assert.deepEqual(next.devices.map((device:{id:string})=>device.id),[fresh.devices[0].id],
    'Discovery omits enrolled thermostats even when they still advertise as pairable');
  assert.equal((await request('integrations/mysa/import','POST',token,{...body,scan_id:next.scan_id})).status,409);
  assert.equal(pairs,1);
  // Both household polling and readback are independent of the pairing browser.
  offline = true;
  await eventually(async()=> failedReads > 0 && (await devices())[0]?.reachable===false);
  const before = (await devices())[0];
  const failuresAtSnapshot = failedReads;
  await eventually(async()=> failedReads > failuresAtSnapshot);
  const stale = (await devices())[0];
  assert.equal(stale.reachable,false);
  assert.ok(before.last_seen_at);
  assert.equal(stale.temperature_c,19.5);
  assert.equal(stale.current_mode,'heat');
  assert.equal(stale.last_seen_at,before.last_seen_at);
  assert.equal(stale.temperature_c,before.temperature_c);
  const readLogs = async () => (await (await request('settings/logs','GET',token)).json()).entries
    .filter(({event}: {event:string})=>event.startsWith('mysa-read-'));
  assert.deepEqual((await readLogs()).map(({event,detail}: {event:string;detail:string})=>[event,detail]),[
    ['mysa-read-failed',`Device ${id} · Read could not be confirmed`],
  ]);
  offline = false;
  await eventually(async()=> (await devices())[0]?.reachable === true);
  assert.deepEqual((await readLogs()).map(({event}: {event:string})=>event),['mysa-read-recovered','mysa-read-failed']);
  offline = true;
  assert.equal((await request(`devices/${id}`,'DELETE',member)).status,403);
  assert.equal((await request(`devices/${id}`,'DELETE',token)).status,502);
  assert.equal((await devices()).length,1);
  assert.equal(removals,1);
  await server.close();
  server = undefined;
  using stored = new DatabaseSync(dbPath,{readOnly:true});
  assert.equal(stored.prepare('SELECT count(*) AS n FROM mysa_bindings').get()?.n,1);
  offline = false; temperature = 21;
  server = await start();
  token = (await request('auth/sign-in','POST',undefined,{username:'mysa-owner',password})).headers.get('X-Roost-Session')!;
  const recovery = 'integrations/mysa/recovery';
  assert.equal((await request(recovery,'POST',member,{id,action:'forget'})).status,403);
  assert.equal((await request(recovery,'POST',token,{id,action:'check'},false)).status,403);
  assert.deepEqual(await (await request(recovery,'POST',token,{id,action:'status'})).json(),{status:'unconfirmed'});
  assert.deepEqual(await (await request(recovery,'POST',token,{id,action:'check'})).json(),{status:'still_paired'});
  const pending = (await devices())[0];
  assert.equal(pending.name,'Office Mysa');
  assert.equal(pending.reachable,false);
  assert.equal(pending.temperature_c,before.temperature_c);
  assert.equal(removals,1);
  assert.equal(pairs,1);
  assert.equal((await request(`devices/${id}`,'DELETE',token)).status,200);
  assert.equal(removals,2);
  assert.deepEqual(await devices(),[]);
  assert.equal(stored.prepare('SELECT count(*) AS n FROM mysa_bindings').get()?.n,0);
});
