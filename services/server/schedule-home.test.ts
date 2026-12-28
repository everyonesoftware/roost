import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Problem } from './http.js';
import { scheduleHome } from './schedule-home.js';
import { solarKinds } from './schedule-solar.js';

const owner = {id:1, role:'owner'}, member = {id:2, role:'member'};
const collection = '/api/v1/schedules', location = '/api/v1/settings/schedule-location';
const device = 'kasa.example';
const clockOnly = {name:null, latitude:null, longitude:null, time_zone:'UTC'};
const plan = {name:' Porch ', device_id:device, repeat:'daily', enabled:true, rules:[{on:true,triggers:[{kind:'time',time:'12:00'}]}]};

function fixture(t: TestContext, start = '2026-06-22T11:59:58.000Z') {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE records(kind TEXT NOT NULL,id TEXT NOT NULL,body BLOB NOT NULL,PRIMARY KEY(kind,id)) WITHOUT ROWID');
  const enroll = () => db.prepare("INSERT INTO records VALUES('device',?,'{}')").run(device);
  enroll();
  const eligible = (id: string) => !!db.prepare("SELECT 1 FROM records WHERE kind='device' AND id=?").get(id);
  const calls: [string, boolean][] = [];
  const writes: [string, boolean][] = [];
  let at = Date.parse(start);
  let blocked = false;
  let beforeGuard = async () => {};
  let readback = (on: boolean): unknown => ({on});
  const startEngine = () => scheduleHome(db,{eligible, blocked:() => blocked, now:() => at, pollMs:5_000,
    async operate(id,on,guard) {
      calls.push([id,on]);
      await beforeGuard();
      await guard();
      writes.push([id,on]);
      return readback(on);
    },
  });
  let home = startEngine();
  t.after(async () => { await home.stop(); db.close(); });
  async function req(method: string, path: string, body?: unknown, session = owner, recheck = async () => session) {
    return (await home.route(new Request(`http://localhost${path}`, {method, ...(body !== undefined && {
      headers:{'content-type':'application/json'}, body:JSON.stringify(body),
    })}),path,session,recheck))!;
  }
  const get = async (path: string) => (await req('GET',path)).json();
  const configure = async () => req('PUT',location,clockOnly);
  const create = async (body: unknown = plan) => (await req('POST',collection,body)).json();
  return {db, calls, writes, req, get, configure, create, enroll, setBlocked:(value: boolean) => { blocked = value; },
    setTime:(iso: string) => { at = Date.parse(iso); }, advance:(ms: number) => { at += ms; },
    poll:() => home.poll(), setBeforeGuard:(fn: typeof beforeGuard) => { beforeGuard = fn; },
    setReadback:(fn: typeof readback) => { readback = fn; },
    async restart() { await home.stop(); home = startEngine(); },
  };
}
const status = (code: number) => (error: unknown) => error instanceof Problem && error.status === code;

test('the raw HTTP contract is member-readable, with exact owner authorization on writes and location', async t => {
  const f = fixture(t);
  assert.deepEqual(await (await f.req('GET',collection,undefined,member)).json(), []);
  assert.equal(await (await f.req('HEAD',location)).text(), '');
  assert.deepEqual(await f.get(location), {location:null, day:null, events:Object.fromEntries(solarKinds.map(kind => [kind,null]))});
  for (const method of ['GET','HEAD','PUT']) await assert.rejects(f.req(method,location,method === 'PUT' ? clockOnly : undefined,member),status(403));
  await assert.rejects(f.req('POST',collection,plan,member), status(403));
  for (const replacement of [member,{id:7,role:'owner'},{id:1,role:'member'}]) {
    await assert.rejects(f.req('PUT',location,clockOnly,owner,async () => replacement), status(403));
    await assert.rejects(f.req('POST',collection,plan,owner,async () => replacement), status(403));
  }
  await assert.rejects(f.create(), status(422));
  const locationReply = await f.configure();
  assert.equal(locationReply.status, 200);
  assert.deepEqual((await locationReply.json()), {location:clockOnly, day:'2026-06-22',events:Object.fromEntries(solarKinds.map(kind => [kind,null]))});
  const reply = await f.req('POST',collection,plan);
  assert.equal(reply.status,201);
  const row = await reply.json();
  assert.match(row.id,/^schedule\.[\da-f-]{36}$/);
  assert.deepEqual(row,{...plan, name:'Porch', id:row.id, next:{at:'2026-06-22T12:00:00.000Z',kind:'time',on:true},last:null});
  const path = `${collection}/${row.id}`;
  assert.deepEqual(await (await f.req('GET',path,undefined,member)).json(),row);
  assert.equal((await f.req('HEAD',path)).status,200);
  assert.equal(await (await f.req('HEAD',path)).text(),'');
  assert.equal((await f.req('PATCH',path)).headers.get('allow'),'GET, HEAD, PUT');
  await assert.rejects(f.req('PUT',path,{...plan,enabled:false},owner,async () => ({id:1,role:'member'})),status(403));
  const paused = await (await f.req('PUT',path,{...plan,enabled:false})).json();
  assert.deepEqual(paused,{...row,enabled:false,next:null});
  assert.deepEqual(await f.get(collection),[paused]);
  assert.deepEqual(f.calls,[]);
});

test('input validation rejects sensitive or malformed fields and requires coordinates only for enabled solar triggers', async t => {
  const f = fixture(t);
  await f.configure();
  for (const input of [{...clockOnly,time_zone:'+01:00'}, {...clockOnly,time_zone:'PST'}, {...clockOnly,time_zone:'Unreal/Zone'}, {...clockOnly,name:'Incomplete'},
    {name:'Bad',latitude:91,longitude:0,time_zone:'UTC'}]) await assert.rejects(f.req('PUT',location,input), status(422));
  const solar = {...plan,rules:[{on:true,triggers:[{kind:'sunset'}]}]};
  await assert.rejects(f.create(solar),status(422));
  assert.equal((await f.create({...solar,enabled:false})).next,null);
  await assert.rejects(f.create({...plan,device_id:'missing'}),status(422));
  await assert.rejects(f.create({...plan,rules:[{on:true,triggers:[{kind:'sunset',time:'12:00'}]}]}),status(422));
  await assert.rejects(f.create({...plan,rules:[{on:true,triggers:[{kind:'time',time:'24:00'}]}]}),status(422));
  await assert.rejects(f.create({...plan,last:null}),status(400));
  const coords = {name:'Seattle',latitude:47.60,longitude:-122.33,time_zone:'America/Los_Angeles'};
  const preview = await (await f.req('PUT',location,coords)).json();
  assert.equal(preview.day,'2026-06-22');
  assert.match(preview.events.sunset,/^2026-06-23T/);
  const row = await f.create(solar);
  assert.equal(row.next.at,preview.events.sunset);
  await f.configure();
  await f.req('PUT',location,coords);
  assert.equal((await f.get(`${collection}/${row.id}`)).enabled,false);
});

test('a fresh in-window occurrence is claimed once and confirmed only after readback', async t => {
  const f = fixture(t);
  await f.configure();
  const row = await f.create(), path = `${collection}/${row.id}`;
  let release!: () => void;
  let started!: () => void;
  const startedPromise = new Promise<void>(resolve => { started = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  f.setBeforeGuard(() => { started(); return hold; });
  f.advance(3_000);
  const poll = f.poll();
  try {
    await startedPromise;
    assert.equal((await f.get(path)).last.outcome,'unconfirmed');
  } finally { release(); }
  await poll;
  assert.deepEqual(f.writes,[[device,true]]);
  assert.deepEqual((await f.get(path)).last,{at:'2026-06-22T12:00:00.000Z',on:true,kind:'time',outcome:'confirmed'});
  await f.restart();
  f.setTime('2026-06-22T11:59:59.000Z');
  await f.poll();
  assert.equal((await f.get(path)).next.at,'2026-06-23T12:00:00.000Z');
  f.advance(1_500);
  await f.poll();
  assert.deepEqual(f.calls,[[device,true]]);
});

test('an unsuccessful readback is persisted without retry', async t => {
  const f = fixture(t);
  await f.configure();
  const row = await f.create();
  f.setReadback(() => ({on:false}));
  f.advance(3_000);
  await f.poll();
  f.advance(1_000);
  await f.poll();
  assert.deepEqual(f.writes,[[device,true]]);
  assert.equal((await f.get(`${collection}/${row.id}`)).last.outcome,'unconfirmed');
});

test('no action is replayed after resume, startup, maintenance, or a save at the trigger instant', async t => {
  const f = fixture(t);
  await f.configure();
  await f.create();
  f.advance(10_000);
  await f.poll();
  f.setTime('2026-06-23T12:00:00.000Z');
  await f.restart();
  await f.poll();
  f.setTime('2026-06-24T11:59:59.000Z');
  f.setBlocked(true);
  await f.poll();
  f.advance(1_000);
  f.setBlocked(false);
  await f.poll();
  f.setTime('2026-06-25T11:59:59.000Z');
  await f.poll();
  f.advance(1_000);
  await f.create();
  await f.restart();
  await f.poll();
  assert.deepEqual(f.calls,[]);
});

test('an observed maintenance hold invalidates a sweep already queued for that instant', async t => {
  const f = fixture(t);
  await f.configure();
  await f.create();
  f.advance(3_000);
  const queued = f.poll();
  f.setBlocked(true);
  void f.poll();
  f.setBlocked(false);
  await queued;
  f.advance(1_000);
  await f.poll();
  assert.deepEqual(f.calls,[]);
});

test('a save at the trigger instant never backfills that occurrence', async t => {
  const f = fixture(t);
  await f.configure();
  f.advance(2_000);
  const row = await f.create();
  f.advance(1_000);
  await f.poll();
  assert.equal(row.next.at,'2026-06-23T12:00:00.000Z');
  assert.deepEqual(f.calls,[]);
});

test('the hardware-boundary guard retires edited, removed and delayed occurrences', async t => {
  const f = fixture(t);
  await f.configure();
  const {id} = await f.create(), path = `${collection}/${id}`;
  f.setBeforeGuard(async () => { await f.req('PUT',path,{...plan,name:'Changed'}); });
  f.advance(3_000);
  await f.poll();
  assert.equal((await f.get(path)).last.outcome,'unconfirmed');
  f.setTime('2026-06-23T11:59:59.000Z');
  await f.poll();
  f.setBeforeGuard(async () => { f.advance(6_000); });
  f.advance(1_500);
  await f.poll();
  assert.equal((await f.get(path)).last.outcome,'unconfirmed');
  f.setTime('2026-06-24T11:59:59.000Z');
  await f.poll();
  f.setBeforeGuard(async () => { f.db.prepare("DELETE FROM records WHERE kind='device' AND id=?").run(device); f.enroll(); });
  f.advance(1_500);
  await f.poll();
  assert.equal((await f.get(path)).enabled,false);
  assert.equal((await f.get(path)).next,null);
  assert.deepEqual(f.writes,[]);
  assert.equal(f.calls.length,3);
});

test('clock and solar triggers in the same minute are independent and use the local repeat day', async t => {
  const f = fixture(t,'2026-06-21T12:00:00Z');
  const coords = {name:'Greenwich',latitude:51.48,longitude:0,time_zone:'Etc/UTC'};
  const preview = await (await f.req('PUT',location,coords)).json();
  const solar = Date.parse(preview.events.solar_noon);
  const clock = new Date(Math.floor(solar / 60_000) * 60_000).toISOString();
  const body = {...plan, repeat:'weekends', rules:[{on:true,triggers:[{kind:'time',time:clock.slice(11,16)}]},{on:false,triggers:[{kind:'solar_noon'}]}]};
  await f.create({...body,repeat:'weekdays'});
  const row = await f.create(body);
  f.setTime(clock);
  f.advance(-500);
  await f.poll();
  f.advance(500);
  await f.poll();
  f.setTime(preview.events.solar_noon);
  f.advance(-500);
  await f.poll();
  f.advance(500);
  await f.poll();
  assert.deepEqual(f.writes,[[device,true],[device,false]]);
  assert.equal((await f.get(`${collection}/${row.id}`)).last.kind,'solar_noon');
});

test('a slow operation does not discard a newer event observed during continuous polling', async t => {
  const f = fixture(t,'2026-06-21T12:00:00Z');
  const coords = {name:'Greenwich',latitude:51.48,longitude:0,time_zone:'Etc/UTC'};
  const {events} = await (await f.req('PUT',location,coords)).json();
  const noon = Date.parse(events.solar_noon);
  const clock = new Date(Math.floor(noon / 60_000) * 60_000).toISOString();
  assert.ok(noon - Date.parse(clock) > 5_000);
  await f.create({...plan, rules:[{on:true,triggers:[{kind:'time',time:clock.slice(11,16)}]},{on:false,triggers:[{kind:'solar_noon'}]}]});
  let release!: () => void;
  let started!: () => void;
  const holding = new Promise<void>(resolve => { release = resolve; });
  const starting = new Promise<void>(resolve => { started = resolve; });
  f.setBeforeGuard(() => { started(); return holding; });
  f.setTime(clock);
  f.advance(-500);
  await f.poll();
  f.advance(500);
  const slow = f.poll();
  try {
    await starting;
    for (let time = Date.parse(clock) + 1_000; time <= noon; time += 1_000) {
      f.advance(1_000);
      void f.poll();
    }
  } finally { release(); }
  await slow;
  f.advance(1_000);
  await f.poll();
  assert.deepEqual(f.calls,[[device,true],[device,false]]);
  assert.deepEqual(f.writes,[[device,false]]);
});
