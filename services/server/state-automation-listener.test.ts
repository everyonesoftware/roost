import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { startServer } from './main.js';
import type { KasaAdapter } from './kasa.js';
import type { DaikinAdapter, DaikinReading } from './daikin.js';
import type { MysaAdapter, MysaReading } from './mysa.js';

const path = '/api/v1/state-automations';
const kasaAdapter: KasaAdapter = {
  async discover() { return []; },
  async read() { throw new Error('Unexpected device read'); },
  async power() { throw new Error('Unexpected device write'); },
};

test('state automation collection requires authentication and starts empty', async t => {
  const scratch = process.env.ROOST_TEST_TMP ?? resolve('.test-data');
  mkdirSync(scratch,{recursive:true,mode:0o700});
  const dir = mkdtempSync(join(scratch,'roost-state-'));
  const server = await startServer({dbPath:join(dir,'private','roost.sqlite'),port:0,kasaAdapter});
  t.after(async()=>{await server.close();rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
  const credentials = {username:'owner',password:'Disposable state listener account'};
  const setup = await fetch(`${server.url}/api/v1/auth/setup`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(credentials)});
  assert.equal(setup.status,201,await setup.text());
  assert.equal((await fetch(`${server.url}${path}`)).status,401);
  const headers = {Authorization:`Bearer ${setup.headers.get('x-roost-session')}`};
  const response = await fetch(`${server.url}${path}`,{headers});
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{automations:[],devices:[]});
  const head = await fetch(`${server.url}${path}`,{headers,method:'HEAD'});
  assert.equal(head.status,200);
  assert.equal(await head.text(),'');
});

async function fixture(t: TestContext, staggered = false, extraTargets = 0) {
  const scratch = process.env.ROOST_TEST_TMP ?? resolve('.test-data');
  mkdirSync(scratch,{recursive:true,mode:0o700});
  const dir = mkdtempSync(join(scratch,'roost-state-fixture-'));
  const climate = {key:'111111123456',address:'192.168.24.11',name:'Fixture climate'};
  const climates = staggered ? [climate,{key:'111111123457',address:'192.168.24.13',name:'Fixture second climate'}] : [climate];
  const plug = {key:'fixture-target',address:'192.168.24.21',name:'Fixture plug',model:'Fixture',kind:'switch' as const};
  const peer = {...plug,key:'fixture-peer',address:'192.168.24.22',name:'Fixture peer'};
  const plugs = [plug,peer,...Array.from({length:extraTargets},(_,i)=>({...plug,
    key:`fixture-extra-${i}`,address:`192.168.24.${23+i}`,name:`Fixture extra ${i}`}))];
  const writes: {key:string; on:boolean}[] = [];
  const power = new Map(plugs.map(device=>[device.key,false]));
  const live = (address: string) => {
    const device = plugs.find(item=>item.address === address);
    assert.ok(device);
    return {...device,on:power.get(device.key)!};
  };
  let reading: DaikinReading | undefined = {temperature_c:22,outdoor_temperature_c:8,humidity_percent:42,setpoint_c:22,power_on:true,reported_mode:'heat'};
  const previous = () => ({outdoor_temperature_c:8,humidity_percent:42,setpoint_c:22,power_on:true,reported_mode:'heat'});
  const heldReads = new Map<number,(value:number|undefined)=>void>();
  let controlReads = false;
  let reads = 0, held = false, mismatch = false;
  let beforeWrite: ((key:string)=>Promise<void>)|undefined;
  const kasaAdapter: KasaAdapter = {
    async discover() { return plugs.map(item=>live(item.address)); },
    async read(address) { return live(address); },
    async power(address,key,on,guard) {
      assert.equal(live(address).key,key);
      assert.equal(typeof guard,'function');
      await beforeWrite?.(key);
      await guard?.(power.get(key)!);
      writes.push({key,on});
      if (!mismatch) power.set(key,on);
      return live(address);
    },
  };
  const daikinAdapter: DaikinAdapter = {
    listNetworks() { return []; },
    async discover() { return climates; },
    async read(address,key,signal) {
      const index = climates.findIndex(item=>item.address === address && item.key === key);
      assert.ok(index >= 0);
      reads++;
      let value = reading;
      if (controlReads) {
        const temperature_c = await new Promise<number|undefined>(resolve=>{
          const abort = ()=>resolve(undefined);
          signal?.addEventListener('abort',abort,{once:true});
          heldReads.set(index,temperature=>{
            signal?.removeEventListener('abort',abort);
            resolve(temperature);
          });
        });
        heldReads.delete(index);
        value = temperature_c === undefined ? undefined : {...previous(),temperature_c};
      }
      if (!value) throw new Error('Fixture connection unavailable');
      return {...climates[index],...value};
    },
  };
  const mysaCandidate = {endpoint:{address:'192.168.24.12',port:57959,id:'C2:AA:BB:CC:DD:EE',featureFlags:0},name:'Fixture Mysa',availableToPair:true};
  const pairing = {key:'fixture-only'};
  let mysaReading: MysaReading = {temperatureC:22,humidityPercent:42,setpointC:22};
  const mysaAdapter: MysaAdapter = {
    async discover() { return [mysaCandidate]; },
    async verify(candidate) { return candidate; },
    async pair(endpoint,pin) { assert.deepEqual(endpoint,mysaCandidate.endpoint);assert.equal(pin,'135-79-246');return pairing; },
    async read(endpoint,keys) { assert.deepEqual(endpoint,mysaCandidate.endpoint);assert.deepEqual(keys,pairing);return mysaReading; },
    async unpair(endpoint,keys) { assert.deepEqual(endpoint,mysaCandidate.endpoint);assert.deepEqual(keys,pairing); },
  };
  const dbPath=join(dir,'private','roost.sqlite');
  const options = {dbPath,port:0,kasaAdapter,daikinAdapter,daikinPollMs:30,mysaAdapter,mysaPollMs:30,maintenance:()=>held};
  let server: Awaited<ReturnType<typeof startServer>>|undefined;
  t.after(async()=>{await server?.close();rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
  const credentials = (username:string)=>({username,password:'Disposable state listener account'});
  let owner: string|undefined;
  async function call(url: string,status: number,method = 'GET',body?: unknown,token=owner) {
    const response = await fetch(`${server!.url}${url}`,{method,
      headers:{Origin:server!.url,...(body!==undefined && {'Content-Type':'application/json'}),...(token && {Authorization:`Bearer ${token}`})},
      ...(body!==undefined && {body:JSON.stringify(body)}),signal:AbortSignal.timeout(8000)});
    const text = await response.text();
    assert.equal(response.status,status,`${method} ${url}: ${text}`);
    return {data:text ? JSON.parse(text) : undefined,token:response.headers.get('x-roost-session')!};
  }
  server = await startServer(options);
  owner = (await call('/api/v1/auth/setup',201,'POST',credentials('owner'))).token;
  async function enroll(provider:string,count:number) {
    const integration = `/api/v1/integrations/${provider}`;
    const {data:scan} = await call(`${integration}/discover`,200,'POST',{});
    assert.equal(scan.devices.length,count);
    const devices = scan.devices.map(({id}:{id:string})=>({id,...(provider === 'mysa' ? {room:'Unassigned',pin:'135-79-246'} : {room:'Fixture Room'})}));
    await call(`${integration}/import`,201,'POST',{scan_id:scan.scan_id,devices});
    return devices.map(({id}:{id:string})=>id) as string[];
  }
  const [source,secondSource] = await enroll('daikin',climates.length);
  controlReads = staggered;
  const [target,other,...extras] = await enroll('kasa',plugs.length);
  function draft(operator:string,value:number|null,on=true,property='temperature_c') {
    return {name:'Watch a device',enabled:true,rules:[{source_id:source,property,operator,value,target_id:target,on}]};
  }
  async function eventually(check:()=>unknown|Promise<unknown>) {
    for (let i=0;i<120;i++) { if (await check()) return; await delay(10); }
    assert.fail('Timed out waiting for fixture observation or result');
  }
  async function sample(temperature_c: number|undefined, humidity: number|null=42) {
    reading = temperature_c === undefined ? undefined : {...previous(),temperature_c,humidity_percent:humidity ?? undefined};
    const targetReads = reads + 2;
    await eventually(()=>reads >= targetReads);
  }
  async function deliver(index:number,temperature:number|undefined) {
    await eventually(()=>heldReads.has(index));
    heldReads.get(index)!(temperature);
    // Once released, both adapters use only resolved promises. Drain this
    // dispatch before letting the next source report.
    await turn();
  }
  return {call,source,secondSource,target,other,extras,plug,writes,draft,eventually,sample,deliver,dbPath,enroll,mysaSample:(reading:MysaReading)=>{mysaReading=reading;},member:async()=>{
    await call('/api/v1/accounts',201,'POST',credentials('member'));
    return (await call('/api/v1/auth/sign-in',200,'POST',credentials('member'))).token;
  },restart:async()=>{
    await server?.close(); server=undefined;
    server=await startServer(options);
    owner=(await call('/api/v1/auth/sign-in',200,'POST',credentials('owner'),undefined)).token;
  },hold:(value:boolean)=>{held=value;},mismatch:(value:boolean)=>{mismatch=value;},beforeWrite:(callback?:(key:string)=>Promise<void>)=>{beforeWrite=callback;}};
}

test('owner mutations use revisions, preserve threshold latches and confirm only readback', async t=>{
  const {call,source,target,other,plug,writes,draft,sample,member,restart,eventually,mismatch} = await fixture(t);
  const memberToken = await member();
  const list = (await call(path,200,'GET',undefined,memberToken)).data;
  assert.deepEqual(list.devices.find((item:{id:string})=>item.id===source),{id:source,name:'Fixture climate',room:'Fixture Room',
    properties:['temperature_c','outdoor_temperature_c','humidity_percent','setpoint_c','power_on'],actions:[]});
  assert.deepEqual(list.devices.find((item:{id:string})=>item.id===target),{id:target,name:plug.name,room:'Fixture Room',properties:['on'],actions:['on','off']});
  const plan = draft('goes_below',21);
  await call(path,403,'POST',plan,memberToken);
  await call(path,422,'POST',{...plan,rules:[{...plan.rules[0],operator:'unknown'}]});
  const saved = (await call(path,201,'POST',plan)).data;
  assert.match(saved.id,/^state\.[0-9a-f-]{36}$/);
  assert.deepEqual(saved,{...plan,id:saved.id,revision:1,last:null});
  const detail = `${path}/${saved.id}`;
  assert.equal((await call(detail,200,'HEAD',undefined,memberToken)).data,undefined);
  await call(detail,403,'PUT',{...plan,revision:1},memberToken);
  await call(detail,403,'DELETE',undefined,memberToken);
  await call(detail,422,'PUT',plan);
  await sample(22);
  assert.deepEqual(writes,[]);
  await sample(20);
  await eventually(async()=> (await call(detail,200)).data.last?.outcome === 'confirmed');
  assert.deepEqual(writes,[{key:plug.key,on:true}]);
  const last = (await call(detail,200)).data.last;
  assert.deepEqual(last,{at:last.at,outcome:'confirmed',rule:0,on:true});
  assert.ok(Number.isFinite(Date.parse(last.at)));
  await sample(21);
  await sample(20);
  await sample(undefined);
  await sample(20);
  await call(detail,200,'PUT',{...plan,revision:1,enabled:false});
  await call(detail,409,'PUT',{...plan,revision:1});
  await call(detail,200,'PUT',{...plan,revision:2});
  await restart();
  await sample(20);
  assert.deepEqual(writes,[{key:plug.key,on:true}],'equality, outage, pause and restart must not rearm a waiting threshold');
  await sample(22);
  // Turn the plug off externally, then simulate an acknowledged write whose readback stays off.
  await call(`/api/v1/devices/${target}`,200,'PATCH',{on:false});
  mismatch(true);
  await sample(20);
  await eventually(async()=> (await call(detail,200)).data.last?.outcome === 'unconfirmed');
  await sample(19.9);
  await sample(19);
  assert.deepEqual(writes,[{key:plug.key,on:true},{key:plug.key,on:false},{key:plug.key,on:true}]);
  const reverse = {name:'Second direction',enabled:true,rules:[{source_id:other,property:'on',operator:'equal',value:true,target_id:target,on:true}]};
  const reverseId = (await call(path,201,'POST',reverse)).data.id;
  await call(path,422,'POST',{...reverse,rules:[{...reverse.rules[0],source_id:target,target_id:other}]});
  await call(`/api/v1/devices/${source}`,200,'DELETE');
  const removed = (await call(detail,200)).data;
  assert.equal(removed.enabled,false);
  assert.equal(removed.revision,4);
  assert.equal((await call(path,200)).data.devices.some((device:{id:string})=>device.id===source),false);
  await call(detail+'?revision=3',409,'DELETE');
  await call(detail+'?revision=4',204,'DELETE');
  await call(detail,404);
  await call(`${path}/${reverseId}`,200);
});

test('uninterrupted change samples suppress stale writes and opposing actions conflict', async t=>{
  const {call,target,writes,draft,sample,beforeWrite,eventually} = await fixture(t);
  const rule = draft('any_change',null,true,'humidity_percent');
  const saved = (await call(path,201,'POST',rule)).data;
  const detail = `${path}/${saved.id}`;
  await sample(22);
  await sample(22,null);
  assert.ok((await call(path,200)).data.devices.some((device:{properties:string[]})=>device.properties.includes('humidity_percent')));
  await sample(22,39);
  assert.deepEqual(writes,[],'missing samples establish a baseline');
  await sample(22,37);
  await eventually(async()=> (await call(detail,200)).data.last?.outcome === 'confirmed');
  assert.equal(writes.length,1);
  await call(detail+'?revision=1',204,'DELETE');
  const incoming = draft('less_than',21);
  const opposite = (await call(path,201,'POST',{...incoming,rules:[incoming.rules[0],{...incoming.rules[0],on:false}]})).data;
  const oppositePath = `${path}/${opposite.id}`;
  await sample(20);
  assert.equal((await call(oppositePath,200)).data.last.outcome,'conflict');
  assert.equal(writes.length,1);
  await call(oppositePath+'?revision=1',204,'DELETE');
  await sample(22);
  let entered = false;
  let release!:()=>void;
  const gate = new Promise<void>(resolve=>{release=resolve;});
  beforeWrite(async()=>{entered=true;await gate;});
  try {
    const low = (await call(path,201,'POST',incoming)).data;
    await sample(20);
    await eventually(()=>entered);
    // Pause before releasing the identity-verified command, without maintenance or a source outage.
    await call(`${path}/${low.id}`,200,'PUT',{...incoming,revision:1,enabled:false});
    release();
    beforeWrite();
    await sample(20);
    assert.equal(writes.length,1);
    assert.equal((await call(`/api/v1/devices`,200)).data.find((device:{id:string})=>device.id===target).on,true);
  } finally { release(); }
});

test('a held crossing survives newer continuously qualifying readings exactly once', async t=>{
  const {call,plug,writes,draft,sample,beforeWrite,eventually} = await fixture(t);
  const plan = draft('goes_below',21);
  const {data:{id}} = await call(path,201,'POST',plan);
  await sample(22);
  let entered = false, release!:()=>void;
  const gate = new Promise<void>(resolve=>{release=resolve;});
  beforeWrite(async()=>{entered=true;await gate;});
  try {
    await sample(20);
    await eventually(()=>entered);
    await sample(19.9);
    release();
    await turn();
    await sample(18);
    assert.deepEqual(writes,[{key:plug.key,on:true}]);
    assert.equal((await call(`${path}/${id}`,200)).data.last?.outcome,'confirmed');
  } finally { release(); }
});

test('equality, the opposite side, a rule revision, or pause retires a held crossing', async t=>{
  const {call,plug,writes,draft,sample,beforeWrite,eventually} = await fixture(t);
  const plan = draft('goes_below',21);
  const {data:{id}} = await call(path,201,'POST',plan);
  for (const invalidate of ['equality','opposite','revision','pause']) {
    await sample(22);
    let entered = false, release!:()=>void;
    const gate = new Promise<void>(resolve=>{release=resolve;});
    beforeWrite(async()=>{entered=true;await gate;});
    try {
      await sample(20);
      await eventually(()=>entered);
      if (invalidate === 'revision') await call(`${path}/${id}`,200,'PUT',{...plan,revision:1,name:'Renamed watch'});
      else if (invalidate === 'pause') {
        await call(`${path}/${id}`,200,'PUT',{...plan,revision:2,enabled:false});
        await call(`${path}/${id}`,200,'PUT',{...plan,revision:3});
      } else await sample(invalidate === 'equality' ? 21 : 22);
      if (invalidate !== 'opposite') await sample(19.9);
      release();
      await turn();
      assert.deepEqual(writes,[],invalidate);
    } finally { release(); beforeWrite(); }
  }
  await sample(22);
  await sample(20);
  assert.deepEqual(writes,[{key:plug.key,on:true}]);
});

test('source outage or maintenance retires an in-flight trigger without losing its latch', async t=>{
  const {call,source,writes,draft,sample,hold,beforeWrite,eventually} = await fixture(t);
  const plan = draft('goes_below',21);
  await call(path,201,'POST',plan);
  for (const maintenance of [false,true]) {
    await sample(22);
    let entered = false, release!:()=>void;
    const gate = new Promise<void>(resolve=>{release=resolve;});
    beforeWrite(async()=>{entered=true;await gate;});
    try {
      await sample(20);
      await eventually(()=>entered);
      if (maintenance) {
        hold(true);
        await call(path,503);
        hold(false);
      } else {
        await sample(undefined);
        const devices = (await call('/api/v1/devices',200)).data;
        assert.equal(devices.find((item:{id:string})=>item.id===source).reachable,false);
      }
      // Recover while the old authorize callback is still held. Its source
      // generation remains retired and the next matching sample cannot rearm.
      await sample(20);
      release();
      beforeWrite();
      await sample(20);
      assert.deepEqual(writes,[]);
    } finally { hold(false);release(); }
  }
  await sample(22);
  await sample(20);
  await eventually(()=>writes.length === 1);
});

for (const grouped of [false,true]) test(`staggered opposing level readings cannot cycle ${grouped ? 'a sync group' : 'a switch'}`, async t=>{
  const {call,secondSource,target,other,plug,writes,draft,deliver} = await fixture(t,true);
  if (grouped) await call('/api/v1/automations',201,'POST',{device_ids:[target,other],enabled:true,virtual_device_name:null});
  const low = draft('less_than',21);
  const high = draft('greater_than',21,false);
  const onId = (await call(path,201,'POST',low)).data.id;
  const offId = (await call(path,201,'POST',{...high,rules:[{...high.rules[0],source_id:secondSource,target_id:grouped ? other : target}]})).data.id;
  for (let i=0;i<3;i++) {
    await deliver(0,20);
    await deliver(1,22);
  }
  assert.deepEqual(writes,[],'fresh but staggered persistent demands must not alternate power');
  assert.equal((await call(`${path}/${onId}`,200)).data.last?.outcome,'conflict');
  assert.equal((await call(`${path}/${offId}`,200)).data.last?.outcome,'conflict');
  // An observed outage removes that demand without evaluating its stored 22°C.
  await deliver(1,undefined);
  await deliver(0,20);
  assert.deepEqual(writes.map(({key})=>key).sort(),grouped ? ['fixture-peer',plug.key].sort() : [plug.key]);
  assert.ok(writes.every(({on})=>on));
  await deliver(1,22);
  assert.equal(writes.length,grouped ? 2 : 1);
});

test('opposite non-overlapping thresholds still operate on each fresh match', async t=>{
  const {call,plug,writes,draft,sample,eventually} = await fixture(t);
  const low = draft('less_than',20);
  const high = draft('greater_than',23,false);
  await call(path,201,'POST',{...low,rules:[low.rules[0],high.rules[0]]});
  await sample(19);
  await eventually(()=>writes.filter(({on})=>on).length >= 2);
  await sample(24);
  await eventually(()=>writes.filter(({on})=>!on).length >= 2);
  assert.ok(writes.every(({key})=>key === plug.key));
  const firstOff = writes.findIndex(({on})=>!on);
  assert.ok(firstOff > 0 && writes.slice(firstOff).every(({on})=>!on));
});

test('an unobserved newly enabled opposing level rule vetoes a held identity-verified write', async t=>{
  const {call,secondSource,writes,draft,deliver,beforeWrite,eventually} = await fixture(t,true);
  await call(path,201,'POST',draft('less_than',21));
  const high = draft('greater_than',21,false);
  await deliver(1,20); // No enabled rule is observing this source yet.
  await deliver(0,22);
  let entered = false, release!:()=>void;
  const gate = new Promise<void>(resolve=>{release=resolve;});
  beforeWrite(async()=>{entered=true;await gate;});
  try {
    await deliver(0,20);
    await eventually(()=>entered);
    await call(path,201,'POST',{...high,rules:[{...high.rules[0],source_id:secondSource}]});
    release();
    await turn();
    assert.deepEqual(writes,[]);
  } finally { release(); }
});

test('opposing level requests veto a crossing already held at the physical write boundary', async t=>{
  const {call,secondSource,writes,draft,deliver,beforeWrite,eventually} = await fixture(t,true);
  const crossing = (await call(path,201,'POST',draft('goes_below',21))).data.id;
  const low = (await call(path,201,'POST',draft('less_than',19))).data.id;
  const high = draft('greater_than',21,false);
  const opposite = (await call(path,201,'POST',{...high,rules:[{...high.rules[0],source_id:secondSource}]})).data.id;
  await deliver(0,22);
  await deliver(1,20);
  let entered = false, release!:()=>void;
  const gate = new Promise<void>(resolve=>{release=resolve;});
  beforeWrite(async()=>{entered=true;await gate;});
  try {
    await deliver(0,20);
    await eventually(()=>entered);
    await deliver(1,20);
    await deliver(0,18); // A level request joins the already active crossing.
    await deliver(1,22); // The opposing level conflicts before either may write.
    release();
    await turn();
    assert.deepEqual(writes,[]);
    for (const id of [crossing, low, opposite]) assert.equal((await call(`${path}/${id}`,200)).data.last?.outcome,'conflict');
  } finally { release();beforeWrite(); }
});

for (const rearmed of [false,true]) test(rearmed
  ? 'a freshly rearmed crossing waits for its canceled worker to exit'
  : 'opposite crossings conflict at a held physical write even when all workers are busy', async t=>{
  const {call,secondSource,target,other,extras,plug,writes,draft,deliver,beforeWrite,eventually} = await fixture(t,true,2);
  const on = draft('goes_below',21);
  const off = draft('goes_above',21,false);
  const onId = (await call(path,201,'POST',on)).data.id;
  const offId = (await call(path,201,'POST',{...off,rules:[{...off.rules[0],source_id:secondSource}]})).data.id;
  await call(path,201,'POST',{...on,rules:[other,...extras].map(target_id=>({...on.rules[0],target_id}))});
  await deliver(0,22);
  await deliver(1,20);

  const holds = new Map<string,()=>void>();
  beforeWrite(key=>new Promise<void>(resolve=>holds.set(key,resolve)));
  try {
    await deliver(0,20);
    await eventually(()=>holds.size === 4);
    await deliver(1,22);
    const before = await Promise.all([onId,offId].map(async id=>(await call(`${path}/${id}`,200)).data.last?.outcome));
    assert.deepEqual(before,['conflict','conflict']);
    if (rearmed) {
      await deliver(0,22); // Rearm the earlier On rule while its canceled write unwinds.
      await deliver(1,22); // The opposing crossing is still latched, not a fresh request.
      await deliver(0,20);
      assert.deepEqual(writes,[]);
    }
    const newWrites:string[] = [];
    beforeWrite(async key=>{newWrites.push(key);});
    holds.get(plug.key)!();
    await turn();
    if (rearmed) {
      await eventually(()=>writes.length > 0);
      assert.deepEqual(newWrites,[plug.key]);
      assert.deepEqual(writes,[{key:plug.key,on:true}]);
    } else assert.deepEqual(writes,[],'the other three guarded operations are still held');
  } finally { beforeWrite();for (const release of holds.values()) release(); }
});

test('sync membership is part of the state dispatch graph', async t=>{
  const {call,target,other,plug,writes,draft,sample,eventually} = await fixture(t);
  const syncPath = '/api/v1/automations';
  const group = {device_ids:[target,other],enabled:true,virtual_device_name:null};
  const edge = {name:'Power edge',enabled:true,rules:[{source_id:other,property:'on',operator:'equal',value:true,target_id:target,on:false}]};
  const edgeId = (await call(path,201,'POST',edge)).data.id;
  const sync = (await call(syncPath,201,'POST',group)).data;
  await call(path,422,'POST',edge);
  const refresh = `/api/v1/devices/${other}/refresh`;
  await call(refresh,200,'POST');
  // A real fixture command updates the sync members, but the Kasa readback
  // does not itself execute state rules. The subsequent refresh sees the edge.
  await call(`/api/v1/devices/${other}`,200,'PATCH',{on:true});
  assert.equal(writes.length,2);
  await call(refresh,200,'POST');
  await eventually(async()=> (await call(`${path}/${edgeId}`,200)).data.last?.outcome === 'conflict');
  assert.equal(writes.length,2);
  await call(`${path}/${edgeId}?revision=1`,204,'DELETE');
  const active = (await call(path,201,'POST',draft('goes_below',21,false))).data;
  await sample(20);
  await eventually(async()=> (await call(`${path}/${active.id}`,200)).data.last?.outcome === 'confirmed');
  assert.deepEqual(writes.filter(({on})=>!on).map(({key})=>key).sort(),[plug.key,'fixture-peer'].sort());
  await call(`${syncPath}/${sync.id}`,200,'PUT',{...group,enabled:false});
});

test('Mysa observations dispatch through the listener and removal disables dependent rules atomically', async t=>{
  const {call,draft,enroll,dbPath,eventually,writes,plug,mysaSample} = await fixture(t);
  const [mysa] = await enroll('mysa',1);
  assert.deepEqual((await call(path,200)).data.devices.find((item:{id:string})=>item.id===mysa),
    {id:mysa,name:'Fixture Mysa',room:'Unassigned',properties:['temperature_c','humidity_percent','setpoint_c'],actions:[]});
  const plan = draft('goes_above',23);
  const record = (await call(path,201,'POST',{...plan,rules:[{...plan.rules[0],source_id:mysa}]})).data;
  const detail = `${path}/${record.id}`;
  assert.deepEqual(writes,[],'enrollment and save do not send power');
  mysaSample({temperatureC:24,humidityPercent:41});
  await eventually(async()=> (await call(detail,200)).data.last?.outcome === 'confirmed');
  assert.deepEqual(writes,[{key:plug.key,on:true}]);
  // Fail inside the state-automation trigger, after the provider removal
  // transaction has started. The local enrollment must not partially vanish.
  using sql = new DatabaseSync(dbPath);
  sql.exec(`CREATE TRIGGER reject_state_pause BEFORE UPDATE OF enabled ON state_automations
    WHEN NEW.enabled=0 BEGIN SELECT RAISE(ABORT,'fixture rollback'); END;`);
  await call(`/api/v1/devices/${mysa}`,202,'DELETE');
  assert.equal((await call(detail,200)).data.revision,1);
  assert.equal((await call(detail,200)).data.enabled,true);
  assert.ok(sql.prepare("SELECT id FROM records WHERE kind='device' AND id=?").get(mysa));
  assert.ok(sql.prepare('SELECT id FROM mysa_bindings WHERE id=?').get(mysa));
  sql.exec('DROP TRIGGER reject_state_pause');
  await call('/api/v1/integrations/mysa/recovery',200,'POST',{id:mysa,action:'check'});
  const removed = (await call(detail,200)).data;
  assert.equal(removed.revision,2);
  assert.equal(removed.enabled,false);
  assert.equal((await call(path,200)).data.devices.some((device:{id:string})=>device.id===mysa),false);
  assert.deepEqual(writes,[{key:plug.key,on:true}]);
});
