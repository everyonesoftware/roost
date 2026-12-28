import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { startServer } from './main.js';
import type { KasaAdapter } from './kasa.js';

const path = '/api/v1/schedules';
const locationPath = '/api/v1/settings/schedule-location';
const location = {name:'Seattle', latitude:47.60, longitude:-122.33, time_zone:'America/Los_Angeles'};
const password = 'Disposable schedule listener account';

test('scheduled actions use the authenticated listener and persist confirmed Kasa readback', async t => {
  const scratch = process.env.ROOST_TEST_TMP ?? resolve('.test-data');
  mkdirSync(scratch,{recursive:true,mode:0o700});
  const dir = mkdtempSync(join(scratch,'roost-schedule-'));
  const plug = {key:'coop-outlet',address:'192.168.23.12',name:'Chicken Coop Light',model:'Fixture',kind:'switch' as const};
  const writes: boolean[] = [];
  let on = false;
  let now = Date.parse('2026-12-28T03:59:58Z'); // 7:59:58 PM at the saved home
  const live = () => ({...plug,on});
  const kasaAdapter: KasaAdapter = {
    async discover() { return [live()]; },
    async read() { return live(); },
    async power(address,key,desired,guard) {
      assert.equal(address,plug.address);
      assert.equal(key,plug.key);
      assert.equal(typeof guard,'function');
      await guard?.(on);
      writes.push(desired);
      on = desired;
      return live();
    },
  };
  const options = {dbPath:join(dir,'private','roost.sqlite'),port:0,kasaAdapter};
  const clock = {now:()=>now,pollMs:25};
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  t.after(async()=>{await server?.close();rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
  server = await startServer(options,clock);
  async function call(url: string,status: number,method = 'GET',body?: unknown,token?: string) {
    const response = await fetch(`${server!.url}${url}`,{method,
      headers:{...(body!==undefined && {'Content-Type':'application/json'}),...(token && {Authorization:`Bearer ${token}`})},
      ...(body!==undefined && {body:JSON.stringify(body)}),signal:AbortSignal.timeout(8000)});
    const text = await response.text();
    assert.equal(response.status,status,`${method} ${url}: ${text}`);
    return {data:text ? JSON.parse(text) : undefined,token:response.headers.get('x-roost-session')!,headers:response.headers};
  }
  const credentials = (username:string)=>({username,password});
  const {token:owner} = await call('/api/v1/auth/setup',201,'POST',credentials('owner'));
  await call('/api/v1/accounts',201,'POST',credentials('member'),owner);
  const {token:member} = await call('/api/v1/auth/sign-in',200,'POST',credentials('member'));
  await call(path,401);
  assert.deepEqual((await call(path,200,'GET',undefined,owner)).data,[]);
  await call(locationPath,403,'GET',undefined,member);
  await call(locationPath,403,'PUT',location,member);
  await call(locationPath,422,'PUT',{...location,time_zone:'Not/AZone'},owner);
  const saved = await call(locationPath,200,'PUT',location,owner);
  assert.deepEqual(saved.data.location,location);
  assert.equal(saved.data.day,'2026-12-27');
  assert.ok(Number.isFinite(Date.parse(saved.data.events.solar_midnight)));
  const kasaPath = '/api/v1/integrations/kasa';
  const {data:scan} = await call(`${kasaPath}/discover`,200,'POST',{},owner);
  const device_id: string = scan.devices[0].id;
  await call(`${kasaPath}/import`,201,'POST',{scan_id:scan.scan_id,devices:[{id:device_id,room:'Coop'}]},owner);
  const draft = {name:'Chicken Coop Lights',enabled:true,device_id,repeat:'daily',rules:[
    {on:true,triggers:[{kind:'sunset'},{kind:'time',time:'20:00'}]},
    {on:false,triggers:[{kind:'sunrise'},{kind:'time',time:'06:00'}]},
  ]};
  await call(path,403,'POST',draft,member);
  await call(path,422,'POST',{...draft,device_id:'unknown'},owner);
  const {data:schedule} = await call(path,201,'POST',draft,owner);
  assert.match(schedule.id,/^schedule\./);
  assert.deepEqual(schedule.rules,draft.rules);
  assert.equal(schedule.last,null);
  assert.deepEqual(schedule.next,{at:'2026-12-28T04:00:00.000Z',kind:'time',on:true});
  assert.deepEqual(writes,[],'saving a schedule performs no Kasa write');
  const route = `${path}/${schedule.id}`;
  const memberList = await call(path,200,'GET',undefined,member);
  assert.deepEqual(memberList.data,[schedule]);
  assert.equal(memberList.headers.get('x-roost-schedule-time-zone'),location.time_zone);
  now = Date.parse('2026-12-28T04:00:01Z');
  let result;
  for (let i=0;i<50;i++) {
    result = (await call(route,200,'GET',undefined,owner)).data;
    if (result.last?.outcome === 'confirmed') break;
    await delay(35);
  }
  assert.deepEqual(result.last,{at:'2026-12-28T04:00:00.000Z',kind:'time',on:true,outcome:'confirmed'});
  assert.deepEqual(writes,[true]);
  const {data:devices} = await call('/api/v1/devices',200,'GET',undefined,member);
  assert.equal(devices.find((row:{id:string})=>row.id===device_id).on,true);
  await call(route,403,'PUT',{...draft,enabled:false},member);
  assert.equal((await call(route,200,'PUT',{...draft,enabled:false},owner)).data.next,null);
  await server.close(); server = undefined;
  now = Date.parse('2026-12-28T14:00:05Z'); // after the 6 AM occurrence
  server = await startServer(options,clock);
  const {token:newOwner} = await call('/api/v1/auth/sign-in',200,'POST',credentials('owner'));
  assert.deepEqual((await call(route,200,'GET',undefined,newOwner)).data.last,result.last);
  assert.deepEqual((await call(locationPath,200,'GET',undefined,newOwner)).data.location,location);
  await call(route,200,'PUT',draft,newOwner);
  await delay(110);
  assert.deepEqual(writes,[true],'restart and resume must not replay missed actions');
});
