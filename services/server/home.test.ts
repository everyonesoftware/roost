import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { routeHome } from './home.js';

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE records (
    kind TEXT NOT NULL, id TEXT NOT NULL, body BLOB NOT NULL,
    PRIMARY KEY (kind, id)
  ) WITHOUT ROWID`);
  const request = (method: string, path: string, body?: unknown) =>
    routeHome(db, new Request(`http://127.0.0.1/api/v1/${path}`, {
      method,
      ...(body === undefined ? {} : {
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      }),
    }));
  async function expectJson(method: string, path: string, status: number, body?: unknown) {
    const result = await request(method, path, body);
    assert.ok(result, `${method} ${path} should be handled`);
    assert.equal(result.status, status);
    return result.json();
  }
  return { db, request, expectJson };
}

test('integrations return the ordered simulation catalog', async (t) => {
  const { expectJson } = fixture(t);
  assert.deepEqual(await expectJson('GET', 'integrations', 200), {
    mode: 'simulation',
    providers: [
      { id: 'kasa', name: 'TP-Link Kasa' }, { id: 'daikin', name: 'Daikin' },
      { id: 'mysa', name: 'Mysa' }, { id: 'samsung', name: 'Samsung' },
      { id: 'eufy', name: 'Eufy' }, { id: 'zigbee', name: 'Generic Zigbee' },
    ],
  });
});

test('home route matching preserves HEAD, method rejection, and fallback', async (t) => {
  const { db, request } = fixture(t);
  const head = await request('HEAD', 'dashboard');
  assert.equal(head?.status, 200);
  assert.equal(head.body, null);
  const wrongMethod = await request('DELETE', 'devices');
  assert.equal(wrongMethod?.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET, HEAD, POST');
  assert.equal(await request('GET', 'absent'), null);
  assert.equal(await routeHome(db, new Request('http://127.0.0.1/healthz')), null);
});

test('simulated devices keep kind-specific settings and are listed by ID', async (t) => {
  const { request, expectJson } = fixture(t);
  assert.deepEqual(await expectJson('GET', 'devices', 200), []);
  const lock = { id: 'z-lock', name: 'Door', provider: 'zigbee', kind: 'lock' };
  const thermostat = { id: 'a-temp', name: 'Hall', provider: 'mysa', kind: 'thermostat' };
  assert.deepEqual(await expectJson('POST', 'devices', 201, { ...lock, name: ' Door ' }),
    { ...lock, on: true, simulated: true });
  assert.deepEqual(await expectJson('POST', 'devices', 201, thermostat),
    { ...thermostat, mode: 'off', setpoint_f: 68, simulated: true });
  await assert.rejects(request('POST', 'devices', lock), { status: 409, message: 'ID already exists' });
  await assert.rejects(request('PATCH', 'devices/a-temp', { on: false }), { status: 422 });
  await assert.rejects(request('PATCH', 'devices/a-temp', { setpoint_f: 46.5 }), { status: 400 });
  await assert.rejects(request('PATCH', 'devices/a-temp', { setpoint_f: 91 }), { status: 422 });
  await assert.rejects(request('PATCH', 'devices/missing', { on: false }), { status: 404 });
  await expectJson('PATCH', 'devices/z-lock', 200, { on: false });
  await expectJson('PATCH', 'devices/a-temp', 200, { mode: 'cool', setpoint_f: 45 });
  assert.deepEqual(await expectJson('GET', 'devices', 200), [
    { ...thermostat, mode: 'cool', setpoint_f: 45, simulated: true },
    { ...lock, on: false, simulated: true },
  ]);
});

test('dashboard replacement preserves layout order and rejects invalid pins', async (t) => {
  const { request, expectJson } = fixture(t);
  assert.deepEqual(await expectJson('GET', 'dashboard', 200), { sections: [] });
  for (const id of ['a', 'b']) {
    await expectJson('POST', 'devices', 201, { id, name: id, provider: 'kasa', kind: 'light' });
  }
  const sections = [
    { id: 'z', name: 'Favorites', device_ids: ['b', 'a'] },
    { id: 'a', name: 'Other', device_ids: [] },
  ];
  assert.deepEqual(await expectJson('PUT', 'dashboard', 200, {
    sections: [sections[0], { id: 'a', name: ' Other ', device_ids: null }],
  }), { sections });
  for (const device_ids of [['a', 'a'], ['missing']]) {
    await assert.rejects(request('PUT', 'dashboard', { sections: [{ ...sections[0], device_ids }] }),
      { status: 422 });
  }
  await assert.rejects(request('PUT', 'dashboard', { sections: [{ ...sections[0], unexpected: true }] }),
    { status: 400 });
  assert.deepEqual(await expectJson('GET', 'dashboard', 200), { sections });
});

test('scene actions are validated and returned in execution order', async (t) => {
  const { request, expectJson } = fixture(t);
  assert.deepEqual(await expectJson('GET', 'scenes', 200), []);
  const thermostat = { id: 'a', name: 'Hall', provider: 'daikin', kind: 'thermostat' };
  const light = { id: 'b', name: 'Porch', provider: 'kasa', kind: 'light' };
  await expectJson('POST', 'devices', 201, thermostat);
  await expectJson('POST', 'devices', 201, light);
  const actions = [{ device_id: 'b', on: false }, { device_id: 'a', mode: 'heat', setpoint_f: 73 }];
  const scene = { id: 'night', name: 'Night', actions };
  for (const [badActions, status] of [
    [[{ ...actions[0], unexpected: true }], 400],
    [[{ device_id: 'a', on: true }], 422],
    [[actions[0], actions[0]], 422],
    [[], 422],
  ] as const) {
    await assert.rejects(request('PUT', 'scenes/night', { name: 'Night', actions: badActions }), { status });
  }
  assert.deepEqual(await expectJson('PUT', 'scenes/night', 200, { name: ' Night ', actions }), scene);
  assert.deepEqual(await expectJson('GET', 'scenes', 200), [scene]);
  assert.deepEqual(await expectJson('POST', 'scenes/night/run', 200), {
    scene_id: 'night',
    devices: [
      { ...light, simulated: true, on: false },
      { ...thermostat, simulated: true, mode: 'heat', setpoint_f: 73 },
    ],
  });
});

test('a failed scene run rolls back earlier device updates', async (t) => {
  const { db, request, expectJson } = fixture(t);
  for (const id of ['first', 'second']) {
    await expectJson('POST', 'devices', 201, { id, name: id, provider: 'kasa', kind: 'light' });
  }
  const before = await expectJson('GET', 'devices', 200);
  await expectJson('PUT', 'scenes/all', 200, {
    name: 'All', actions: [{ device_id: 'first', on: true }, { device_id: 'second', on: true }],
  });
  db.exec(`CREATE TRIGGER fail_second BEFORE UPDATE ON records
    WHEN NEW.kind = 'device' AND NEW.id = 'second'
    BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`);
  await assert.rejects(request('POST', 'scenes/all/run'), /simulated write failure/);
  assert.deepEqual(await expectJson('GET', 'devices', 200), before);
  db.exec('DROP TRIGGER fail_second');
  await expectJson('POST', 'scenes/all/run', 200);
});
