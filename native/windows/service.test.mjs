import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { copyFile, cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createOwnerInBrowser } from './browser-smoke.mjs';
import { serviceAccountScript } from './setup-bridge.mjs';

const source = new URL('./service.mjs', import.meta.url);
const dist = process.env.ROOST_SERVICE_TEST_DIST ?? fileURLToPath(new URL('../../dist', import.meta.url));
const output = join(dist, 'roost-service.mjs');
const packaged = process.env.ROOST_SERVICE_PACKAGE;
const owner = { username: 'service-owner', password: 'disposable service owner password' };

test('service browser offers local tray setup but tells remote visitors to finish on the service host', async () => {
  const source = await readFile(new URL('../../services/server/web/accounts.js', import.meta.url), 'utf8');
  const script = serviceAccountScript(source);
  const setupCode = randomBytes(32).toString('hex');
  const local = 'http://127.0.0.1:8080';
  const remote = 'https://roost.test:8443';
  for (const [url, needsSetup, formHidden, copy] of [
    [local, true, true, /Open Roost from its Windows tray icon/],
    [`${local}/#roost-setup=${setupCode}`, true, false, /Choose a local username/],
    [`${remote}/#roost-setup=${setupCode}`, true, true, /Finish owner setup on the Windows service host/],
    [remote, false, false, /Use your local Roost account/],
  ]) {
    const nodes = new Map();
    const getElementById = id => {
      if (!nodes.has(id)) nodes.set(id, { addEventListener() {}, reset() {}, replaceChildren() {}, removeAttribute() {}, close() { this.open = false; } });
      return nodes.get(id);
    };
    const elements = { password: {}, setup_code: { remove() { delete elements.setup_code; } } };
    getElementById('auth-form').elements = elements;
    const location = new URL(url);
    await runInNewContext(script, {
      document: { getElementById, addEventListener() {}, querySelector() {} }, window: { addEventListener() {} },
      location, TextEncoder, setInterval() {},
      history: { replaceState(_state, _title, next) { location.href = new URL(next, location); } },
      fetch: async path => path.endsWith('/setup') ? Response.json({ needs_setup: needsSetup, setup_code_required: needsSetup }) :
        Response.json({}, { status: 401 }),
    });
    assert.equal(getElementById('auth-form').hidden, formHidden);
    assert.match(getElementById('access-copy').textContent, copy);
    assert.equal(location.hash, '');
    assert.equal(elements.setup_code, undefined);
  }
});

async function freePort() {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((done, reject) => listener.close(error => error ? reject(error) : done()));
  return port;
}

async function launch(children, dir, port, nodeArgs) {
  const usePackage = packaged && !nodeArgs;
  const child = spawn(usePackage ? join(packaged, 'RoostService.exe') : process.execPath,
    usePackage ? ['--console', '--data-dir', dir] : [...(nodeArgs ?? [output]), dir], {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    env: { ...process.env, ROOST_PORT: '1', ROOST_URL: 'not a configured origin' },
  });
  const closed = once(child, 'close');
  children.push({ child, closed });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', text => { stdout += text; });
  child.stderr.on('data', text => { stderr += text; });
  const deadline = AbortSignal.timeout(40_000);
  while (!stdout.includes('\n') && child.exitCode === null) {
    await Promise.race([closed, once(child.stdout, 'data', { signal: deadline })]);
  }
  assert.equal(stdout, 'ROOST_READY\n', stderr || 'service did not signal readiness');
  const base = `http://127.0.0.1:${port}`;
  const call = (path, data, token, origin = base) => fetch(base + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { ...(data === undefined ? {} : { 'Content-Type': 'application/json', ...(origin && { Origin: origin }) }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: data === undefined ? undefined : JSON.stringify(data), signal: AbortSignal.timeout(5_000),
  });
  return { call, async stop() {
    child.stdin.end();
    assert.deepEqual(await closed, [0, null], stderr);
    assert.equal(stdout, 'ROOST_READY\n', 'service logs must not contain setup material');
    await assert.rejects(call('/healthz'));
  } };
}

function probe(port, headers, path = '/healthz', body) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, headers, method: body ? 'POST' : 'GET', timeout: 3000 }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.once('timeout', () => req.destroy(new Error('Probe timed out'))).once('error', reject).end(body);
  });
}

test('service upgrade hold gates the real listener until release and fails closed on marker lookup errors', { timeout: 45_000 }, async (t) => {
  const root = await mkdtemp(join(process.env.ROOST_TEST_TEMP || fileURLToPath(new URL('.', import.meta.url)), 'roost-upgrade-test-'));
  const children = [];
  t.after(async () => {
    for (const { child, closed } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed.catch(() => {});
    }
    await rm(root, { recursive: true, force: true });
  });
  const backend = join(root, 'backend');
  await cp(dist, backend, { recursive: true });
  await copyFile(source, join(backend, 'service.mjs'));
  await copyFile(new URL('../../package.json', import.meta.url), join(backend, 'package.json'));
  await symlink(fileURLToPath(new URL('../../node_modules', import.meta.url)), join(backend, 'node_modules'), 'junction');
  const dir = join(root, 'data');
  const port = await freePort();
  const { prepareDatabase } = await import(pathToFileURL(join(dist, 'storage.js')).href);
  prepareDatabase(join(dir, 'roost.sqlite'));
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ port }));
  const marker = join(root, '.upgrade-hold');
  await writeFile(marker, '');
  const fault = join(root, 'marker-io-error');
  const preload = join(root, 'inject-marker-error.mjs');
  // Inject a marker-only I/O failure without requiring administrative ACL changes.
  await writeFile(preload, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
const lstat = fs.lstatSync;
fs.lstatSync = (file, ...args) => {
  if ((file instanceof URL ? fileURLToPath(file) : file) === ${JSON.stringify(marker)} && fs.existsSync(${JSON.stringify(fault)})) {
    throw Object.assign(new Error('test marker lookup failure'), { code: 'EACCES' });
  }
  return lstat(file, ...args);
};
syncBuiltinESMExports();
`);
  const service = await launch(children, dir, port, ['--import', pathToFileURL(preload).href, join(backend, 'service.mjs')]);
  const local = `http://127.0.0.1:${port}`;
  const setupPath = '/api/v1/auth/setup';
  const discover = '/api/v1/integrations/kasa/discover';
  assert.equal((await service.call('/healthz')).status, 200);
  const head = await fetch(`${local}/healthz`, { method: 'HEAD', signal: AbortSignal.timeout(5_000) });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal((await service.call('/healthz', {})).status, 503);
  assert.equal((await service.call('/')).status, 503);
  assert.equal((await service.call(setupPath)).status, 503);
  assert.equal((await service.call('/api/v1/auth/sign-in', owner)).status, 503);
  assert.equal(await probe(port, { 'Content-Length': 100_000 }, setupPath, '{}'), 503);
  assert.equal(await probe(port, { Host: 'unexpected.test' }), 403);
  assert.equal(await readFile(join(dir, 'pending-owner-setup'), 'utf8'), 'pending\n');
  const code = randomBytes(32).toString('hex');
  const grantFile = join(dir, 'desktop-owner-grant.json');
  await writeFile(grantFile, JSON.stringify({ code, expiresAt: Date.now() + 60_000 }), { mode: 0o600 });
  const claim = { ...owner, setup_code: code };
  assert.equal((await service.call(setupPath, claim)).status, 503);

  await rm(marker);
  assert.equal((await service.call('/')).status, 200);
  const created = await service.call(setupPath, claim);
  assert.equal(created.status, 201, 'the blocked request must not have consumed the owner grant');
  const token = created.headers.get('x-roost-session');
  assert.ok(token);

  // An authenticated action must be gated before the normal 422 input check;
  // the invalid address is safe even if the gate regresses.
  await writeFile(marker, '');
  assert.equal((await service.call(discover, { address: '127.0.0.1' }, token)).status, 503);
  await rm(marker);
  await writeFile(fault, '');
  assert.equal((await service.call('/healthz')).status, 200);
  assert.equal((await service.call(discover, { address: '127.0.0.1' }, token)).status, 503);
  await rm(fault);
  assert.equal((await service.call(discover, { address: '127.0.0.1' }, token)).status, 422);
  await service.stop();
});

test('service starts the production listener, protects owner setup and preserves accounts across service restarts', { timeout: 105_000 }, async (t) => {
  const root = await mkdtemp(join(process.env.ROOST_TEST_TEMP || fileURLToPath(new URL('.', import.meta.url)), 'roost-native-test-'));
  const children = [];
  t.after(async () => {
    for (const { child, closed } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed.catch(() => {});
    }
    await rm(root, { recursive: true, force: true });
  });
  const dir = join(root, 'data');
  const port = await freePort();
  const snapshot = join(root, 'backup', 'roost.sqlite');
  const { startServer } = await import(pathToFileURL(join(dist, 'main.js')).href);
  const sourceServer = await startServer({ dbPath: snapshot, port: 0, origins: [new URL('https://old-roost.test')] });
  await sourceServer.close();
  const oldGrant = sourceServer.setupCode;
  assert.ok(oldGrant, 'unclaimed source must have an existing setup grant');
  const originalSnapshot = await readFile(snapshot);
  const { prepareDatabase } = await import(pathToFileURL(join(dist, 'storage.js')).href);
  const destination = prepareDatabase(join(dir, 'roost.sqlite'));
  await writeFile(destination, originalSnapshot);
  const settings = join(dir, 'settings.json');
  await writeFile(settings, JSON.stringify({ port, origins: ['https://roost.test:8443'] }));
  // Staging step mirrors the service package's colocated, compiled backend.
  if (!packaged) {
    await copyFile(source, output);
    if (process.env.ROOST_TEST_BROWSER) {
      assert.ok(process.env.ROOST_SERVICE_TEST_DIST, 'browser staging requires a separate compiled backend');
      const script = new URL('../../services/server/web/accounts.js', import.meta.url);
      await writeFile(join(dist, 'web', 'accounts.js'), serviceAccountScript(await readFile(script, 'utf8')));
    }
  }
  const setupPath = '/api/v1/auth/setup';
  const pendingFile = join(dir, 'pending-owner-setup');
  const grantFile = join(dir, 'desktop-owner-grant.json');
  const local = `http://127.0.0.1:${port}`;
  const writeGrant = (code, expiresAt) => writeFile(grantFile, JSON.stringify({ code, expiresAt }), { mode: 0o600 });
  let first = await launch(children, dir, port);
  assert.equal((await first.call('/healthz')).status, 200);
  assert.equal(await probe(port, { Host: 'roost.test:8443' }), 200);
  assert.equal(await probe(port, { Host: 'roost.test:8443', Origin: `http://127.0.0.1:${port}` }), 403);
  assert.equal(await probe(port, { Host: 'unexpected.test', 'X-Forwarded-Host': 'roost.test:8443' }), 403);
  assert.equal((await first.call('/api/v1/integrations/kasa/discover', {})).status, 401);
  assert.equal((await first.call(setupPath, owner)).status, 403);
  assert.ok(await readFile(pendingFile, 'utf8') === 'pending\n', 'pending marker must not contain a credential');
  await assert.rejects(readFile(grantFile), { code: 'ENOENT' });
  assert.deepEqual(await (await first.call(setupPath)).json(), { needs_setup: true, setup_code_required: true });
  assert.equal((await first.call(setupPath, { ...owner, setup_code: oldGrant })).status, 403);
  assert.ok(originalSnapshot.equals(await readFile(snapshot)), 'the source snapshot must stay unchanged');
  const firstGrant = randomBytes(32).toString('hex');
  await writeGrant(firstGrant, Date.now() + 60_000);
  await first.stop();
  first = await launch(children, dir, port);
  assert.equal(await readFile(pendingFile, 'utf8'), 'pending\n');
  await assert.rejects(readFile(grantFile), { code: 'ENOENT' });
  assert.equal((await first.call(setupPath, { ...owner, setup_code: firstGrant })).status, 403);
  const setup = randomBytes(32).toString('hex');
  const claim = { ...owner, setup_code: setup };
  // The listener and test run in separate processes; don't use a 1 ms clock margin.
  await writeGrant(setup, Date.now() - 60_000);
  assert.equal((await first.call(setupPath, claim)).status, 403);
  await writeFile(grantFile, '{');
  assert.equal((await first.call(setupPath, claim)).status, 403);
  await writeGrant(setup, Date.now() + 60_000);
  assert.equal((await first.call(setupPath, { ...owner, setup_code: firstGrant })).status, 403);
  assert.equal((await first.call(setupPath, claim, undefined, null)).status, 403);
  const remoteBody = JSON.stringify(claim);
  assert.equal(await probe(port, {
    Host: 'roost.test:8443', Origin: 'https://roost.test:8443', Authorization: `Bearer ${setup}`,
    'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(remoteBody),
    'X-Forwarded-Host': new URL(local).host, 'X-Forwarded-Proto': 'http',
  }, setupPath, remoteBody), 403);
  let result;
  if (process.env.ROOST_TEST_BROWSER) {
    await createOwnerInBrowser(process.env.ROOST_TEST_BROWSER, join(root, 'browser'), local,
      setup, owner, 'Windows tray icon');
    result = await first.call('/api/v1/auth/sign-in', owner);
    assert.equal(result.status, 200);
  } else {
    result = await first.call(setupPath, claim);
    assert.equal(result.status, 201);
  }
  const token = result.headers.get('x-roost-session');
  assert.ok(token);
  const logsPath = '/api/v1/settings/logs';
  assert.equal((await first.call(logsPath)).status,401);
  const initialLogs = (await (await first.call(logsPath,undefined,token)).json()).entries;
  assert.equal(initialLogs[0].event,'server-start');
  const coordinatorsPath = '/api/v1/settings/zigbee/coordinators';
  assert.equal((await first.call(coordinatorsPath)).status,401);
  const zigbee = await first.call(coordinatorsPath,undefined,token);
  const inventory = await zigbee.json();
  assert.equal(zigbee.status,200,JSON.stringify(inventory));
  assert.equal(inventory.supported,true);
  assert.ok(Array.isArray(inventory.coordinators));
  for (const row of inventory.coordinators) {
    assert.deepEqual(Object.keys(row).sort(), row.port === null ? ['model','port'] : ['model','port','test_id']);
    assert.equal(row.model,'Nortek HUSBZB-1');
    if (row.port !== null) assert.match(row.port,/^COM[1-9][0-9]{0,4}$/);
  }
  const staleZigbee = {test_id:'00000000-0000-4000-8000-000000000000'};
  for (const path of ['/api/v1/settings/zigbee/test-connection','/api/v1/settings/zigbee/check-network']) {
    assert.equal((await first.call(path,staleZigbee)).status,401);
    assert.equal((await first.call(path,staleZigbee,token)).status,409);
  }
  await assert.rejects(readFile(pendingFile), { code: 'ENOENT' });
  await assert.rejects(readFile(grantFile), { code: 'ENOENT' });
  assert.equal((await first.call(setupPath, claim)).status, 409);
  const access = '/api/v1/settings/allowed-urls';
  const managed = 'https://roost-managed.test:8080';
  const managedHost = new URL(managed).host;
  assert.equal(await probe(port, { Host: managedHost }), 403);
  assert.equal((await first.call(access, { url: 'http://roost.test:8443' }, token)).status, 409);
  const saved = await first.call(access, { url: managed }, token);
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { fixed_urls: [local, 'https://roost.test:8443'], managed_urls: [managed] });
  assert.equal(await probe(port, { Host: managedHost }), 200);
  assert.equal(await probe(port, { Host: managedHost }, '/api/v1/devices'), 401);
  // A deliberately invalid address can't trigger physical network activity. A
  // 422 proves we reached the live Kasa input gate rather than preview's 501.
  assert.equal((await first.call('/api/v1/integrations/kasa/discover', { address: '127.0.0.1' }, token)).status, 422);
  await first.stop();
  const second = await launch(children, dir, port);
  assert.equal(await probe(port, { Host: managedHost }), 200);
  assert.deepEqual(await (await second.call(setupPath)).json(), { needs_setup: false });
  await assert.rejects(readFile(pendingFile), { code: 'ENOENT' });
  await assert.rejects(readFile(grantFile), { code: 'ENOENT' });
  const signedIn = await second.call('/api/v1/auth/sign-in', owner);
  assert.equal(signedIn.status,200);
  const afterRestart = await second.call(logsPath,undefined,signedIn.headers.get('x-roost-session'));
  assert.equal(afterRestart.status,200);
  assert.deepEqual((await afterRestart.json()).entries.slice(1),initialLogs);
  await second.stop();
});