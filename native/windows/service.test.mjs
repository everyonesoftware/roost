import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createOwnerInBrowser } from './browser-smoke.mjs';

const source = new URL('./service.mjs', import.meta.url);
const output = fileURLToPath(new URL('../../dist/roost-service.mjs', import.meta.url));
const packaged = process.env.ROOST_SERVICE_PACKAGE;
const owner = { username: 'service-owner', password: 'disposable service owner password' };

async function freePort() {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((done, reject) => listener.close(error => error ? reject(error) : done()));
  return port;
}

async function launch(children, dir, port) {
  const child = spawn(packaged ? join(packaged, 'RoostService.exe') : process.execPath,
    packaged ? ['--console', '--data-dir', dir] : [output, dir], {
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
  const call = (path, data, token) => fetch(base + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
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

function probe(port, headers) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path: '/healthz', headers, timeout: 3000 }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.once('timeout', () => req.destroy(new Error('Probe timed out'))).once('error', reject).end();
  });
}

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
  const { startServer } = await import('../../dist/main.js');
  const sourceServer = await startServer({ dbPath: snapshot, port: 0, origins: [new URL('https://old-roost.test')] });
  await sourceServer.close();
  const oldGrant = sourceServer.setupCode;
  assert.ok(oldGrant, 'unclaimed source must have an existing setup grant');
  const originalSnapshot = await readFile(snapshot);
  const { prepareDatabase } = await import('../../dist/storage.js');
  const destination = prepareDatabase(join(dir, 'roost.sqlite'));
  await writeFile(destination, originalSnapshot);
  const settings = join(dir, 'settings.json');
  await writeFile(settings, JSON.stringify({ port, origins: ['https://roost.test:8443'] }));
  // Staging step mirrors the service package's colocated, compiled backend.
  if (!packaged) {
    await copyFile(source, output);
  }
  let first = await launch(children, dir, port);
  assert.equal((await first.call('/healthz')).status, 200);
  assert.equal(await probe(port, { Host: 'roost.test:8443' }), 200);
  assert.equal(await probe(port, { Host: 'roost.test:8443', Origin: `http://127.0.0.1:${port}` }), 403);
  assert.equal(await probe(port, { Host: 'unexpected.test', 'X-Forwarded-Host': 'roost.test:8443' }), 403);
  assert.equal((await first.call('/api/v1/integrations/kasa/discover', {})).status, 401);
  assert.equal((await first.call('/api/v1/auth/setup', owner)).status, 403);
  const firstGrant = (await readFile(join(dir, 'pending-owner-setup'), 'utf8')).trim();
  assert.match(firstGrant, /^[0-9a-f]{64}$/);
  assert.equal(firstGrant === oldGrant, false, 'import must not reuse a setup grant from the previous server');
  assert.equal((await first.call('/api/v1/auth/setup', { ...owner, setup_code: oldGrant })).status, 403);
  assert.ok(originalSnapshot.equals(await readFile(snapshot)), 'the source snapshot must stay unchanged');
  await first.stop();
  first = await launch(children, dir, port);
  const setup = (await readFile(join(dir, 'pending-owner-setup'), 'utf8')).trim();
  assert.match(setup, /^[0-9a-f]{64}$/);
  assert.equal(setup === firstGrant, false, 'a service restart must retire the previous grant');
  assert.equal((await first.call('/api/v1/auth/setup', { ...owner, setup_code: firstGrant })).status, 403);
  let result;
  if (packaged && process.env.ROOST_TEST_BROWSER) {
    await createOwnerInBrowser(process.env.ROOST_TEST_BROWSER, join(root, 'browser'), `http://127.0.0.1:${port}`,
      setup, owner, 'Windows service setup helper');
    result = await first.call('/api/v1/auth/sign-in', owner);
    assert.equal(result.status, 200);
  } else {
    result = await first.call('/api/v1/auth/setup', { ...owner, setup_code: setup });
    assert.equal(result.status, 201);
  }
  const token = result.headers.get('x-roost-session');
  assert.ok(token);
  await assert.rejects(readFile(join(dir, 'pending-owner-setup')), { code: 'ENOENT' });
  // A deliberately invalid address can't trigger physical network activity. A
  // 422 proves we reached the live Kasa input gate rather than preview's 501.
  assert.equal((await first.call('/api/v1/integrations/kasa/discover', { address: '127.0.0.1' }, token)).status, 422);
  await first.stop();
  const second = await launch(children, dir, port);
  assert.deepEqual(await (await second.call('/api/v1/auth/setup')).json(), { needs_setup: false });
  await assert.rejects(readFile(join(dir, 'pending-owner-setup')), { code: 'ENOENT' });
  assert.equal((await second.call('/api/v1/auth/sign-in', owner)).status, 200);
  await second.stop();
});