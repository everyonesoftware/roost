import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { automationHome } from './automation-home.js';

async function fixture(t: TestContext, initial = {a:false,b:false,c:false}) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE records(kind TEXT,id TEXT,body BLOB,PRIMARY KEY(kind,id))');
  const save = db.prepare('INSERT OR REPLACE INTO records(kind,id,body) VALUES(?,?,?)');
  const reports = new Map(Object.entries(initial));
  const writes: [string,boolean][] = [];
  const store = (id: string, on: boolean, reachable = true) => save.run('device',id,JSON.stringify({id,on,reachable,kind:'switch',simulated:false,provider:'kasa'}));
  for (const [id,on] of reports) {
    save.run('kasa-binding',id,JSON.stringify({address:id}));
    store(id,on);
  }
  let read: (id: string, on: boolean) => void = () => {};
  let beforeWrite: (id: string) => void = () => {};
  const engine = automationHome(db, {
    smartThingsConnected:() => false, smartThingsEpoch:() => 0, blocked:() => false,
    async operate({id},on,guard,_observation,expected) {
      await guard();
      if (on !== undefined) {
        beforeWrite(id);
        if (expected !== undefined && reports.get(id) !== expected) throw new Error('Target state changed');
        writes.push([id,on]);
        reports.set(id,on);
      }
      const captured = reports.get(id)!;
      store(id,captured);
      if (on === undefined) read(id,captured);
      return {on:captured};
    },
  });
  t.after(async () => { await engine.stop(); db.close(); });
  const path = '/api/v1/automations';
  const owner = {id:1,role:'owner'};
  const response = await engine.route(new Request(`http://127.0.0.1${path}`, {
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({device_ids:[...reports.keys()],enabled:true,virtual_device_name:'All lights'}),
  }),path,owner,async () => owner);
  assert.equal(response?.status,201);
  await engine.poll();
  return {engine,reports,writes,store,onRead(fn: typeof read) { read=fn; },onBeforeWrite(fn: typeof beforeWrite) { beforeWrite=fn; }};
}

test('a recovered device establishes a baseline even if another reader has restored its reachable flag', async t => {
  const {engine,reports,writes,store} = await fixture(t);
  engine.invalidate('a');
  reports.set('a',true);
  store('a',true);
  await engine.poll();
  assert.deepEqual(writes,[]);
  assert.equal(engine.virtualDevices()[0].on,undefined);
  reports.set('b',true);
  await engine.poll();
  assert.deepEqual(writes,[['c',true]],'a later confirmed change still propagates');
});

test('a suspension discards the old baseline and does not actuate on return', async t => {
  const {engine,reports,writes} = await fixture(t);
  engine.invalidate();
  reports.set('a',true);
  await engine.poll();
  assert.deepEqual(writes,[]);
});

test('an opposing change during an observation round prevents fanout', async t => {
  const {engine,reports,writes,onRead} = await fixture(t,{a:false,b:true,c:false});
  reports.set('a',true);
  onRead(id => { if (id === 'c') reports.set('b',false); });
  await engine.poll();
  assert.deepEqual(writes,[]);
  assert.equal(engine.virtualDevices()[0].on,undefined);
});

test('an autonomous command requires the target still to match its sampled state', async t => {
  const {engine,reports,writes,onBeforeWrite} = await fixture(t);
  reports.set('a',true);
  onBeforeWrite(id => { if (id === 'b') reports.set('b',true); });
  await engine.poll();
  assert.deepEqual(writes,[['c',true]],'no write is sent to the changed target');
  assert.equal(engine.virtualDevices()[0].on,undefined,'partial fanout is not presented as confirmed');
});
