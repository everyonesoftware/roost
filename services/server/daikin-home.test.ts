import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { startServer } from './main.js';

const password = 'disposable daikin test account password';
const network = {id:'fixture-lan',name:'Fixture LAN',subnet:'192.168.1.0/24'};
const head = {address:'192.168.1.40',key:'021234567890',name:'Downstairs Daikin'};
const other = {address:'192.168.1.41',key:'021234567891',name:'Upstairs Daikin'};

async function eventually<T>(read: () => Promise<T>, accept: (value: T) => boolean): Promise<T> {
  for (let i=0;i<100;i++) {
    const result = await read();
    if (accept(result)) return result;
    await delay(25);
  }
  throw new Error('Expected Daikin observation did not arrive');
}

test('Daikin owner scan and selective enrollment expose only read-only, identity-matched observations', async t => {
  const dir = await mkdtemp(join(tmpdir(),'roost-daikin-api-'));
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  t.after(async()=>{ await server?.close(); await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100}); });
  let scans=0, reads=0, temperature=21, replaced=false, offline=false;
  const options = {dbPath:join(dir,'private','roost.sqlite'),port:0,daikinPollMs:35,daikinAdapter:{
    listNetworks:()=>[network],
    async discover(ids?: readonly string[]) { scans++; assert.deepEqual(ids,[network.id]); return [head,other]; },
    async read(address:string, key?:string) {
      reads++;
      assert.equal(address,head.address);
      assert.equal(key,head.key);
      if (offline) throw new Error('fixture offline');
      return {...head,key:replaced ? other.key : head.key,temperature_c:temperature,outdoor_temperature_c:2,
        setpoint_c:22,power_on:true,reported_mode:'heat',fan_setting:temperature===21 ? 4 : undefined,
        swing_mode:'vertical' as const, today_runtime_minutes:42};
    },
  }};
  server = await startServer(options);
  const request = async (path:string, status:number, method='GET', token?:string, body?:unknown) => {
    const response = await fetch(`${server!.url}/api/v1/${path}`,{method,headers:{
      ...(token && {Authorization:`Bearer ${token}`}),
      ...(body!==undefined && {'Content-Type':'application/json'}),
    },...(body!==undefined && {body:JSON.stringify(body)})});
    assert.equal(response.status,status,`${method} ${path}`);
    return response;
  };
  const account = (username:string) => ({username,password});
  let owner = (await request('auth/setup',201,'POST',undefined,account('daikin-owner'))).headers.get('X-Roost-Session')!;
  await request('accounts',201,'POST',owner,account('daikin-member'));
  let member = (await request('auth/sign-in',200,'POST',undefined,account('daikin-member'))).headers.get('X-Roost-Session')!;
  const discover='integrations/daikin/discover', add='integrations/daikin/import';
  const scope={network_ids:[network.id]};
  await request(discover,401,'POST',undefined,scope);
  await request(discover,403,'POST',member,scope);
  await request(add,403,'POST',member,{});
  await request(discover,422,'POST',owner,{network_ids:['unlisted-network']});
  assert.equal(scans,0);
  const scan = async () => (await request(discover,200,'POST',owner,scope)).json();
  const old = await scan(), current = await scan();
  assert.deepEqual(current.devices.map(({name,added,local_ip}: {name:string;added:boolean;local_ip:string})=>({name,added,local_ip})),[
    {name:head.name,added:false,local_ip:head.address},{name:other.name,added:false,local_ip:other.address},
  ]);
  assert.doesNotMatch(JSON.stringify(current), /02123456789/);
  const id: string = current.devices[0].id;
  assert.match(id,/^daikin\.[a-f0-9]{32}$/);
  const selected = [{id,room:'Unassigned'}];
  await request(add,409,'POST',owner,{scan_id:old.scan_id,devices:selected});
  assert.equal(reads,0);
  assert.deepEqual(await (await request('devices',200,'GET',member)).json(),[]);
  const enrollment = (await (await request(add,201,'POST',owner,{scan_id:current.scan_id,devices:selected})).json()).devices[0];
  assert.equal(enrollment.id,id);
  assert.equal(enrollment.provider,'daikin');
  assert.equal(enrollment.temperature_c,21);
  assert.equal(enrollment.fan_setting,4);
  assert.equal(enrollment.swing_mode,'vertical');
  assert.equal(enrollment.today_runtime_minutes,42);
  assert.doesNotMatch(JSON.stringify(enrollment), /192\.168|021234567890/);
  assert.equal((await scan()).devices[0].added,true);
  const target=`devices/${id}`, metadata=`${target}/metadata`;
  assert.equal((await request(target,405,'PATCH',member,{on:false})).headers.get('Allow'),'DELETE');
  await request(`${target}/history`,404,'GET',member);
  await request(metadata,403,'PUT',member,{name:'Living room',room:'Downstairs',icon:'default'});
  await request(metadata,200,'PUT',owner,{name:'Living room',room:'Downstairs',icon:'default'});
  const read = async () => (await request(metadata,200,'GET',member)).json();
  replaced=true;
  temperature=25;
  const stale = await eventually(read,row=>row.reachable===false);
  assert.equal(stale.temperature_c,21);
  assert.equal(stale.fan_setting,4);
  assert.equal(stale.name,'Living room');
  replaced=false;
  const fresh = await eventually(read,row=>row.reachable && row.temperature_c===25);
  assert.equal(Object.hasOwn(fresh,'fan_setting'),false);
  assert.ok(fresh.last_seen_at > stale.last_seen_at);
  await server.close();
  offline=true;
  server = await startServer(options);
  owner = (await request('auth/sign-in',200,'POST',undefined,account('daikin-owner'))).headers.get('X-Roost-Session')!;
  member = (await request('auth/sign-in',200,'POST',undefined,account('daikin-member'))).headers.get('X-Roost-Session')!;
  const restored = await read();
  assert.equal(restored.reachable,false);
  assert.equal(restored.temperature_c,25);
  assert.equal(restored.name,'Living room');
  await request(target,403,'DELETE',member);
  await request(target,200,'DELETE',owner);
  assert.deepEqual(await (await request('devices',200,'GET',member)).json(),[]);
  await request(target,404,'PATCH',member,{on:true});
});
