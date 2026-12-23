import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { startServer } from '../../dist/main.js';

const endpoint = {address:'192.168.68.69', id:'C2:AA:BB:CC:DD:EE', port:57959, featureFlags:0};
const choice = {endpoint,name:'Mysa recovery fixture',availableToPair:true};
const keys = {fixture:'private synthetic pairing'};
const password = 'disposable Mysa recovery password';

test('Mysa resumes confirmed pairing and unpairing after a local database failure without replaying hardware writes', async () => {
  const root = await mkdtemp(join(tmpdir(),'roost-mysa-recovery-'));
  const dbPath = join(root,'private','roost.sqlite');
  let server, db, token, pairs = 0, removals = 0, reads = 0, visible = true, scanFails = false;
  const adapter = {
    async discover() { if (scanFails) throw new Error('fixture scan failure'); return visible ? [choice] : []; },
    async verify(candidate) { return candidate; },
    async pair(_endpoint, _pin, confirmed) { pairs++; confirmed?.(keys); return keys; },
    async read() { reads++; return {temperatureC:20, humidityPercent:null}; },
    async unpair(_endpoint, _keys, confirmed) { removals++; confirmed?.(); },
  };
  const request = (path, method='GET', body) => fetch(server.url+'/api/v1/'+path,{method,headers:{
    Origin:server.url, ...(token && {Authorization:`Bearer ${token}`}), ...(body && {'Content-Type':'application/json'}),
  }, ...(body && {body:JSON.stringify(body)})});
  const start = async () => { server = await startServer({dbPath, port:0, mysaAdapter:adapter}); token = undefined; };
  const login = async () => {
    const signIn = await request('auth/sign-in','POST',{username:'recovery-owner',password});
    assert.equal(signIn.status,200);
    token = signIn.headers.get('X-Roost-Session');
  };
  const restart = async () => { await server.close(); server = undefined; await start(); await login(); };
  const recover = async (id, action) => {
    const response = await request('integrations/mysa/recovery','POST',{id,action});
    assert.equal(response.status,200);
    return response.json();
  };
  try {
    await start();
    const setup = await request('auth/setup','POST',{username:'recovery-owner',password});
    assert.equal(setup.status,201);
    token = setup.headers.get('X-Roost-Session');
    db = new DatabaseSync(dbPath);
    const {scan_id,devices} = await (await request('integrations/mysa/discover','POST',{})).json();
    const id = devices[0].id;
    db.exec("CREATE TRIGGER fixture_save_failure BEFORE INSERT ON records WHEN NEW.kind='device' BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    const imported = await request('integrations/mysa/import','POST',{scan_id,devices:[{id,pin:'135-79-246'}]});
    assert.equal(db.prepare('SELECT phase FROM mysa_attempts WHERE id=?').get(id).phase,'paired');
    assert.equal(imported.status,202);
    assert.deepEqual(await imported.json(),{devices:[],pending_save:[id]});
    assert.equal(pairs,1);
    assert.deepEqual(await (await request('devices')).json(),[]);
    await restart();
    visible = false;
    const pending = await (await request('integrations/mysa/discover','POST',{})).json();
    assert.deepEqual(pending.devices,[{id,name:choice.name,model:'HomeKit',kind:'thermostat',added:false,pairable:false,pairing_pending_save:true}]);
    scanFails = true;
    const failedScan = await request('integrations/mysa/discover','POST',{});
    assert.equal(failedScan.status,200);
    const localResults = await failedScan.json();
    assert.match(localResults.scan_error,/Could not scan/);
    assert.deepEqual(localResults.devices,pending.devices,'a confirmed pairing is recoverable even when LAN discovery fails');
    assert.deepEqual(await recover(id,'status'),{status:'paired_pending_save'});
    assert.deepEqual(await recover(id,'save'),{status:'paired_pending_save'});
    assert.equal(reads,0);
    db.exec('DROP TRIGGER fixture_save_failure');
    const added = await recover(id,'save');
    assert.equal(added.status,'added');
    assert.equal(added.device.id,id);
    assert.deepEqual((await (await request('devices')).json()).map(row=>row.id),[id]);
    assert.equal(pairs,1);
    db.exec("CREATE TRIGGER fixture_remove_failure BEFORE DELETE ON records WHEN OLD.kind='device' BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    const removed = await request(`devices/${id}`,'DELETE');
    assert.equal(db.prepare('SELECT phase FROM mysa_attempts WHERE id=?').get(id).phase,'unpaired');
    assert.equal(removed.status,202);
    assert.deepEqual(await removed.json(),{id,status:'unpaired_pending_cleanup'});
    assert.equal(removals,1);
    assert.deepEqual((await (await request('devices')).json()).map(row=>row.id),[id]);
    await restart();
    assert.deepEqual(await recover(id,'status'),{status:'unpaired_pending_cleanup'});
    assert.deepEqual(await recover(id,'check'),{status:'unpaired_pending_cleanup'});
    assert.equal((await request('integrations/mysa/recovery','POST',{id,action:'forget'})).status,409);
    assert.equal(reads,0,'local retries do not need a connection probe');
    db.exec('DROP TRIGGER fixture_remove_failure');
    assert.deepEqual(await recover(id,'check'),{status:'removed'});
    assert.deepEqual(await (await request('devices')).json(),[]);
    assert.equal(removals,1);
  } finally {
    db?.close();
    await server?.close();
    await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});
  }
});

test('Mysa keeps lost replies unresolved across restart and checks or forgets without hardware writes', async t => {
  const root = await mkdtemp(join(tmpdir(),'roost-mysa-unknown-'));
  const dbPath = join(root,'private','roost.sqlite');
  let server, token, pairs = 0, removals = 0, paired = false, visible = true;
  const adapter = {
    async discover() { return visible ? [{...choice,availableToPair:!paired}] : []; },
    async verify() { return {...choice,availableToPair:!paired}; },
    async pair(target,pin,_confirmed,trace) {
      trace('step=pair-setup-start event=http-headers status=470 framing=none');
      trace(`step=pair-setup-start event=http-headers status=470 framing=none ${target.address} ${pin}`);
      paired = true;
      if (++pairs === 1) throw new Error(`fixture dropped pairing reply ${target.address} ${pin}`);
      return keys;
    },
    async read() { if (!paired) throw new Error('not authorized'); return {temperatureC:20,humidityPercent:null}; },
    async unpair() { if (++removals === 2) paired = false; throw new Error('fixture dropped removal reply'); },
  };
  const request = (path, method='GET', body, origin=server.url, session=token) => fetch(server.url+'/api/v1/'+path,{method,headers:{
    Origin:origin, ...(session && {Authorization:`Bearer ${session}`}), ...(body && {'Content-Type':'application/json'}),
  }, ...(body && {body:JSON.stringify(body)})});
  const start = async (first=false) => {
    server = await startServer({dbPath,port:0,mysaAdapter:adapter});
    token = undefined;
    const login = await request(first ? 'auth/setup' : 'auth/sign-in','POST',{username:'recovery-owner',password});
    assert.equal(login.status,first ? 201 : 200);
    token = login.headers.get('X-Roost-Session');
  };
  const restart = async () => { await server.close(); server=undefined; await start(); };
  const discover = async () => (await request('integrations/mysa/discover','POST',{})).json();
  const enroll = (scan,id) => request('integrations/mysa/import','POST',{scan_id:scan.scan_id,devices:[{id,pin:'135-79-246'}]});
  const recovery = (id,action) => request('integrations/mysa/recovery','POST',{id,action});
  try {
    await start(true);
    assert.equal((await request('settings/logs','GET',undefined,server.url,'')).status,401);
    assert.equal((await request('accounts','POST',{username:'logs-member',password})).status,201);
    const member = (await request('auth/sign-in','POST',{username:'logs-member',password},server.url,'')).headers.get('X-Roost-Session');
    assert.ok(member);
    assert.equal((await request('settings/logs','GET',undefined,server.url,member)).status,403);
    let scan = await discover();
    const id = scan.devices[0].id;
    const warn = t.mock.method(console,'warn',()=>{});
    const failed = await enroll(scan,id);
    assert.equal(failed.status,409);
    assert.deepEqual((await failed.json()).unconfirmed,[id]);
    assert.deepEqual(warn.mock.calls.map(call=>call.arguments),[['[Roost Mysa] stage=pairing outcome=failed']]);
    warn.mock.restore();
    await restart();
    const logs = await request('settings/logs');
    assert.equal(logs.status,200);
    assert.equal(logs.headers.get('cache-control'),'no-store');
    const payload = await logs.text();
    assert.doesNotMatch(payload,/fixture dropped pairing reply|135-79-246|192\.168\.|recovery-owner/);
    const {entries} = JSON.parse(payload);
    assert.equal(entries[0].event,'server-start');
    assert.ok(entries.some(row=>row.event==='mysa-pairing' && row.detail==='stage=pairing outcome=failed'));
    const traces = entries.filter(row=>row.event==='mysa-pairing-trace').map(row=>row.detail);
    assert.equal(traces.length,4);
    const attempt = /^attempt=[a-f0-9]{8}/.exec(traces[0])?.[0];
    assert.ok(attempt && traces.every(detail=>detail.startsWith(attempt)));
    assert.match(traces[1],/step=pair-setup-start event=http-headers status=470 framing=none$/);
    assert.equal((await request('settings/logs','POST',{})).status,405);
    visible = false;
    scan = await discover();
    assert.deepEqual(scan.devices,[], 'A persisted unconfirmed attempt alone is not a discovery result');
    assert.equal((await enroll(scan,id)).status,409);
    visible = true;
    scan = await discover();
    assert.deepEqual(scan.devices.map(({id,pairable,pairing_unconfirmed})=>({id,pairable,pairing_unconfirmed})),[{id,pairable:false,pairing_unconfirmed:true}]);
    assert.equal((await enroll(scan,id)).status,409);
    assert.equal(pairs,1);
    paired = false;
    scan = await discover();
    assert.equal(scan.devices[0].pairing_unconfirmed,true);
    assert.equal(scan.devices[0].pairable,true);
    assert.equal(pairs,1,'discovery never retries pairing');
    assert.equal((await enroll(scan,id)).status,201);
    assert.equal(pairs,2);
    assert.equal((await recovery(id,'forget')).status,409,'forget requires unresolved removal');
    assert.equal((await request(`devices/${id}`,'DELETE')).status,502);
    assert.equal(removals,1);
    await restart();
    assert.deepEqual(await (await recovery(id,'status')).json(),{status:'unconfirmed'});
    assert.equal((await request('integrations/mysa/recovery','POST',{id,action:'forget'},'https://not-roost.invalid')).status,403);
    assert.equal((await request('integrations/mysa/recovery','POST',{id,action:'check'},server.url,'')).status,401);
    assert.equal((await request(`devices/${id}`,'DELETE')).status,409);
    assert.deepEqual(await (await recovery(id,'check')).json(),{status:'still_paired'});
    assert.equal(removals,1,'checking never retries removal');
    const another = (await request('auth/sign-in','POST',{username:'recovery-owner',password},server.url,'')).headers.get('X-Roost-Session');
    assert.ok(another);
    assert.equal((await request(`devices/${id}`,'DELETE',undefined,server.url,another)).status,409,'a different session cannot use the check');
    assert.equal((await request(`devices/${id}`,'DELETE')).status,502);
    assert.equal(removals,2);
    assert.deepEqual(await (await recovery(id,'check')).json(),{status:'unconfirmed'});
    assert.deepEqual((await (await request('devices')).json()).map(row=>row.id),[id]);
    assert.deepEqual(await (await recovery(id,'forget')).json(),{status:'forgotten'});
    assert.deepEqual(await (await request('devices')).json(),[]);
    assert.equal(removals,2,'forget is strictly local');
    await restart();
    assert.deepEqual(await (await recovery(id,'status')).json(),{status:'removed'});
  } finally {
    await server?.close();
    await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});
  }
});
