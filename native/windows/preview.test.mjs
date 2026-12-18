import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createOwnerInBrowser } from './browser-smoke.mjs';

const executable = process.env.ROOST_PREVIEW_EXE;
assert.ok(executable, 'Set ROOST_PREVIEW_EXE to the built Roost.exe');
const scratch = process.env.ROOST_PREVIEW_TEST_TMP ?? fileURLToPath(new URL('./', import.meta.url));

test('native executable serves the bundled Roost page on a disposable loopback listener', { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(scratch, 'roost-native-test-'));
  const child = spawn(executable, ['--headless', '--exit-on-stdin-close', '--port', '0', '--db', join(directory, 'private', 'roost.sqlite')], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const setupSeed = randomBytes(32);
  const closed = new Promise(resolve => child.once('close', resolve));
  let stdout = '', spawnError;
  child.on('error', error => { spawnError = error; });
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.resume();
  child.stdin.on('error', error => { spawnError ??= error; });
  child.stdin.write(setupSeed);
  try {
    let origin;
    for (let i = 0; i < 100 && !origin && !spawnError && child.exitCode === null; i++) {
      await delay(100);
      origin = /Roost listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout)?.[1];
    }
    assert.ifError(spawnError);
    assert.ok(origin, 'native loopback listener did not start');
    assert.equal((await fetch(`${origin}/healthz`)).status, 200);
    const page = await fetch(`${origin}/`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<title>Roost<\/title>/);
    assert.equal(html.match(/<meta name="roost-version" content="([^"]*)">/)?.[1] ?? '', process.env.ROOST_BUILD_VERSION ?? '');
    assert.equal((await fetch(`${origin}/accounts.js`)).status, 200);
    assert.equal((await fetch(`${origin}/api/v1/devices`)).status, 401);
    const status = await (await fetch(`${origin}/api/v1/auth/setup`)).json();
    assert.deepEqual(status, { needs_setup: true, setup_code_required: true });
    const missingGrant = await fetch(`${origin}/api/v1/auth/setup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'another-owner', password: 'Disposable test password only' }),
    });
    assert.equal(missingGrant.ok, false);
    assert.equal((await (await fetch(`${origin}/api/v1/auth/setup`)).json()).needs_setup, true);
    const credentials = { username: 'preview-owner', password: 'Disposable test password only' };
    const browser = process.env.ROOST_TEST_BROWSER;
    if (browser) await createOwnerInBrowser(browser, join(directory, 'browser'), origin, setupSeed.toString('hex'), credentials);
    const owner = await fetch(`${origin}/api/v1/auth/${browser ? 'sign-in' : 'setup'}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(browser ? credentials : { ...credentials, setup_code: setupSeed.toString('hex') }),
    });
    assert.ok(owner.ok, `owner authentication returned ${owner.status}`);
    assert.equal((await owner.json()).role, 'owner');
    const token = owner.headers.get('X-Roost-Session');
    assert.ok(token);
    const headers = { Authorization: `Bearer ${token}` };
    assert.equal((await fetch(`${origin}/api/v1/devices`, { headers })).status, 200);
    assert.ok((await fetch(`${origin}/api/v1/auth/sign-out`, { method: 'POST', headers })).ok);
    assert.equal((await fetch(`${origin}/api/v1/devices`, { headers })).status, 401);
    child.stdin.end();
    assert.equal(await Promise.race([closed, delay(5000, 'still running', { ref: false })]), 0, 'closing stdin must shut the preview down cleanly');
    await assert.rejects(fetch(`${origin}/healthz`));
  } finally {
    if (child.exitCode === null) child.kill();
    await closed;
    await rm(directory, { recursive: true, force: true });
  }
});
