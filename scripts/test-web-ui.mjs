import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { startServer } from '../dist/main.js';

const executable = process.env.ROOST_TEST_BROWSER || [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome',
].find(existsSync);
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";
const paths = new Map([['/', 'html'], ['/accounts.css', 'css'], ['/accounts.js', 'js']]);
const expectedVersion = process.env.ROOST_BUILD_VERSION || 'Development build';
const device = {id: 'test-plug', provider: 'kasa', name: '<Desk & lamp>', kind: 'plug', model: 'Test model', simulated: false, on: false, last_seen_at: '2026-12-16T16:00:00.000Z'};

test('owner allows and removes a private HTTPS dashboard from Settings', {timeout:30_000}, async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'roost-urls-ui-'));
  const password = 'fixture-private-passphrase';
  let server, proxy;
  try {
    const keyFile = join(scratch, 'key.pem'), certFile = join(scratch, 'cert.pem');
    execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
      '-addext','subjectAltName=DNS:localhost','-keyout',keyFile,'-out',certFile], {stdio:'pipe'});
    const cert = await readFile(certFile);
    const pin = createHash('sha256').update(new X509Certificate(cert).publicKey.export({type:'spki',format:'der'})).digest('base64');
    server = await startServer({dbPath:join(scratch, 'private', 'roost.sqlite'), port:0});
    proxy = createHttpsServer({key:await readFile(keyFile), cert}, (req, res) => {
      const upstream = request({host:'127.0.0.1', port:server.port, path:req.url, method:req.method, headers:req.headers}, response => {
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
      });
      upstream.on('error', () => res.writeHead(502).end());
      req.pipe(upstream);
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const url = `https://localhost:${proxy.address().port}`;
    await withBrowser(join(scratch, 'browser'), async ({send, until, evaluate, waitFor, click, text, key}) => {
      const go = async url => assert.ifError((await send('Page.navigate', {url})).error);
      const signIn = async () => {
        await waitFor('#auth-form');
        await evaluate(`(() => { const form = document.querySelector('#auth-form'); form.elements.username.value='owner'; form.elements.password.value=${JSON.stringify(password)}; form.requestSubmit(); })()`);
        await waitFor('#shell');
      };
      const settings = async () => { await click('[data-page=settings]'); await click('[data-tab=access]'); };
      const enter = async value => {
        await waitFor('#allowed-url');
        await evaluate(`document.querySelector('#allowed-url').value=${JSON.stringify(value)}; document.querySelector('#allowed-url').focus()`);
        await key('Enter',13);
      };
      await go(url);
      await text('Unexpected Roost host');
      await go(server.url);
      await signIn();
      await send('Emulation.setDeviceMetricsOverride', {width:320, height:650, deviceScaleFactor:1, mobile:false});
      await settings();
      await enter(url+'/dashboard');
      await text('no path, query, fragment, or credentials');
      await enter(url+'/');
      await waitFor('[data-remove-url]');
      assert.equal(await evaluate('document.activeElement.id'), 'allowed-url');
      assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
      await go(url);
      await waitFor('#auth-form');
      await evaluate(`(() => {
        const fetch = window.fetch;
        window.fetch = (input, init) => {
          if (input === '/api/v1/auth/sign-in') window.signInReferrerPolicy = init.referrerPolicy;
          return fetch(input, init);
        };
      })()`);
      await signIn();
      assert.equal(await evaluate('window.signInReferrerPolicy'), 'same-origin');
      await send('Page.reload');
      await waitFor('#shell');
      await settings();
      await text('In use');
      assert.equal(await evaluate('document.querySelectorAll("[data-remove-url]").length'), 0);
      await go(server.url);
      await signIn();
      await settings();
      await click('[data-remove-url]');
      await until('Removed URL disappeared from the saved list', () => evaluate('!document.querySelector("[data-remove-url]")'));
      await go(url);
      await text('Unexpected Roost host');
    }, [`--ignore-certificate-errors-spki-list=${pin}`]);
  } finally {
    if (proxy?.listening) { proxy.closeAllConnections(); await new Promise(resolve => proxy.close(resolve)); }
    await server?.close();
    await rm(scratch, {recursive:true, force:true, maxRetries:10, retryDelay:100}).catch(error => {
      if (!['EBUSY','EPERM'].includes(error.code)) throw error;
    });
  }
});

test('owner discovers, reviews and imports a Kasa device, then switches it by keyboard', {timeout:30_000}, async () => {
  assert.ok(executable, 'Set ROOST_TEST_BROWSER to a Chromium executable');
  const scratch = await mkdtemp(join(tmpdir(), 'roost-ui-'));
  let added, signedIn = false, role = 'owner', conflict = true, scanCount = 0, claimed = false;
  let releaseScan, releaseImport;
  const scanGate = new Promise(resolve => { releaseScan = resolve; });
  const importGate = new Promise(resolve => { releaseImport = resolve; });
  const writes = [];
  const accounts = [{username:'test-user', role:'owner'}];
  const server = createServer(async (req, res) => {
    const respond = (code, value, headers) => res.writeHead(code, {'Content-Type': 'application/json', ...headers}).end(JSON.stringify(value));
    const requestBody = async () => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString();
      return raw ? JSON.parse(raw) : undefined;
    };
    try {
      if (paths.has(req.url)) {
        const ext = paths.get(req.url);
        res.writeHead(200, {'Content-Type': `text/${ext === 'js' ? 'javascript' : ext}`, 'Content-Security-Policy': csp});
        res.end(await readFile(new URL(`../dist/web/accounts.${ext}`, import.meta.url)));
        return;
      }
      const path = req.url.replace('/api/v1/', '');
      if (path === 'auth/setup' && req.method === 'GET') return respond(200, {needs_setup:!claimed, setup_code_required:!claimed});
      if (path === 'auth/setup') {
        if ((await requestBody()).setup_code !== 'test-code') return respond(401, {error:'Wrong setup code'});
        claimed = signedIn = true;
        return respond(201, {}, {'X-Roost-Session': 'test-session'});
      }
      if (path === 'auth/sign-in') { signedIn = true; return respond(200, {}, {'X-Roost-Session': 'test-session'}); }
      if (!signedIn || req.headers.authorization !== 'Bearer test-session' || req.headers.cookie) return respond(401, {error: 'Sign in required'});
      if (path === 'auth/sign-out') { signedIn = false; role = 'member'; return res.writeHead(204).end(); }
      if (path === 'auth/session') return respond(200, {role, username:'test-user'});
      if (path === 'devices' && req.method === 'GET') return respond(200, added ? [added] : []);
      if (path === 'accounts') {
        if (role !== 'owner') return respond(403, {error:'Owner only'});
        if (req.method === 'GET') return respond(200, accounts);
        const member = {username:(await requestBody()).username, role:'member'};
        accounts.push(member);
        return respond(201, member);
      }
      if (path === 'scenes') return respond(200, []);
      if (path === 'integrations') return respond(200, {mode:'simulation', providers:[{id:'kasa', name:'TP-Link Kasa'}]});
      const body = await requestBody();
      writes.push([req.method, path, body]);
      if (path.endsWith('/discover')) {
        if (++scanCount === 1) await scanGate;
        return respond(200, {scan_id:`fixture-scan-${scanCount}`, devices:[{id:device.id, name:device.name, kind:device.kind, model:'EP40(US)', added:!!added, group_id:'fixture-group',outlet:1},{id:'garden',name:'Garden lights',kind:'switch',model:'EP40(US)',added:false,group_id:'fixture-group',outlet:2}], expires_in_seconds:30});
      }
      if (path.endsWith('/import')) {
        if (conflict) { conflict = false; return respond(409, {error:'Discovery expired'}); }
        await importGate;
        added = {...device, room:body.devices[0].room};
        return respond(201, {devices:[added]});
      }
      if (path === 'devices/test-plug') { added.on = body.on; return respond(200, added); }
      if (path === 'devices/test-plug/refresh') { added.on = false; return respond(200, added); }
      respond(404, {error:'Unexpected fixture route'});
    } catch (e) { res.destroy(e); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await withBrowser(scratch, async ({send, until, evaluate, visible, waitFor, click, text, key}) => {
    const signIn = async (setup = false) => {
      await waitFor('#auth-form');
      await evaluate(`document.querySelector('#auth-form [name=username]').value='test-user'; document.querySelector('#auth-form [name=password]').value='sample-passphrase'; ${setup ? "document.querySelector('#auth-form [name=setup_code]').value='test-code';" : ''} document.querySelector('#auth-form').requestSubmit()`);
    };
    await send('Emulation.setDeviceMetricsOverride', {width:1280, height:850, deviceScaleFactor:1, mobile:false});
    await send('Page.navigate', {url:`http://127.0.0.1:${server.address().port}/`});
    await waitFor('#setup-code');
    await signIn(true);
    await waitFor('[data-open]', 'Signed-in owners should see Add devices');
    await text('Add your first device');
    assert.equal(await evaluate('document.body.innerText.includes("Current version")'), false);
    await click('[data-page=settings]');
    await text('Current version');
    await text(expectedVersion);
    await click('[data-page=home]');
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('.shell')).gridTemplateColumns.split(' ')[0]`), '214px');
    await evaluate(`document.querySelector('[data-open]').focus()`);
    await key('Enter', 13);
    await waitFor('#wizard[open]');
    await key('Escape', 27);
    assert.equal(await evaluate('document.activeElement.hasAttribute("data-open")'), true);
    await click('[data-open]');
    await click('[data-kasa]');
    await text('legacy Kasa plugs and switches');
    assert.equal(await evaluate('!!document.querySelector("#wizard input[type=password]")'), false);
    await click('[data-scan="normal"]');
    await text('Checking the local network');
    assert.equal(await evaluate('!!document.querySelector("[data-review]")'), false);
    releaseScan();
    await waitFor('[data-select]');
    await text(device.name);
    await text('Kasa Outdoor Plug');
    assert.equal(await evaluate('document.querySelectorAll(".outlet-group [data-select]").length'),2);
    await click('[data-select]');
    await click('[data-review]');
    await evaluate(`document.querySelector('[data-room]').value='Office'; document.querySelector('[data-room]').dispatchEvent(new Event('input', {bubbles:true}))`);
    await click('[data-import]');
    await text('Discovery expired');
    await click('[data-back]');
    await click('.options summary');
    await evaluate(`document.querySelector('#address').value='192.168.1.24'; document.querySelector('#address').dispatchEvent(new Event('input', {bubbles:true}))`);
    await click('[data-scan="manual"]');
    await click('[data-select]');
    await click('[data-review]');
    await evaluate(`document.querySelector('[data-room]').value='界'.repeat(27); document.querySelector('[data-room]').dispatchEvent(new Event('input', {bubbles:true}))`);
    await click('[data-import]');
    await text('80 UTF-8 bytes maximum');
    await evaluate(`document.querySelector('[data-room]').value='Office'; document.querySelector('[data-room]').dispatchEvent(new Event('input', {bubbles:true}))`);
    await click('[data-import]');
    await text('Adding devices…');
    await key('Escape', 27);
    assert.equal(await evaluate(`document.querySelector('#wizard').open`), true);
    assert.equal(await evaluate('!!document.querySelector("[data-power]")'), false);
    releaseImport();
    await waitFor('[data-power]');
    await text('Office');
    await text('Last reported');
    await evaluate('document.querySelector("[data-power]").focus()');
    await key('Enter', 13);
    await until('Power reflects acknowledged on state', () => evaluate('document.querySelector("[data-power]")?.getAttribute("aria-pressed") === "true"'));
    assert.equal(await evaluate('document.activeElement.hasAttribute("data-power")'), true);
    await click('[data-refresh-device]');
    await until('Refresh reports an externally changed state', () => evaluate('document.querySelector("[data-power]")?.getAttribute("aria-pressed") === "false"'));
    added.on = true;
    await until('Background status updates without any device action', () => evaluate('document.querySelector("[data-power]")?.getAttribute("aria-pressed") === "true"'));
    assert.equal(await evaluate('document.activeElement.hasAttribute("data-power")'), true);
    await send('Emulation.setDeviceMetricsOverride', {width:320, height:600, deviceScaleFactor:1, mobile:false});
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
    assert.deepEqual(writes, [
      ['POST','integrations/kasa/discover',{}],
      ['POST','integrations/kasa/import',{scan_id:'fixture-scan-1',devices:[{id:device.id,room:'Office'}]}],
      ['POST','integrations/kasa/discover',{address:'192.168.1.24'}],
      ['POST','integrations/kasa/import',{scan_id:'fixture-scan-2',devices:[{id:device.id,room:'Office'}]}],
      ['PATCH','devices/test-plug',{on:true}],
      ['POST','devices/test-plug/refresh',undefined],
    ]);
    await click('[data-page=settings]');
    await text('1 connected device');
    await text(expectedVersion);
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
    await click('[data-tab=household]');
    await click('#member-details summary');
    await evaluate(`document.querySelector('#member-user').value='new-member'; document.querySelector('#member-form [name=password]').value='sample-passphrase'; document.querySelector('#member-form').requestSubmit()`);
    await text('new-member · Member');
    await click('#sign-out');
    await signIn();
    await waitFor('[data-power]');
    assert.equal(await evaluate('!!document.querySelector("[data-open]")'), false);
    await click('[data-page=settings]');
    assert.equal(await evaluate('!!document.querySelector("[data-tab=access]")'), false);
    await click('[data-tab=household]');
    await text('Only the owner can add household members.');
    await text(expectedVersion);
    assert.equal(await evaluate(visible('#member-details summary')), 0);
    assert.equal(await evaluate('localStorage.length + sessionStorage.length'), 0);
  }).finally(async () => {
    releaseScan();
    releaseImport();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(scratch, {recursive:true, force:true, maxRetries:10, retryDelay:100}).catch(error => {
      if (!['EBUSY','EPERM'].includes(error.code)) throw error;
    });
  });
});

async function withBrowser(scratch, run, flags = []) {
  assert.ok(executable, 'Set ROOST_TEST_BROWSER to a Chromium executable');
  const browser = spawn(executable, ['--headless=new', '--disable-gpu', '--disable-background-networking', '--no-first-run', '--no-default-browser-check', '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${scratch}`, ...flags, 'about:blank'], {stdio:'ignore'});
  let socket, spawnError;
  browser.on('error', error => { spawnError = error; });
  try {
    const until = async (description, fn) => {
      for (let i = 0; i < 140; i++) { assert.ifError(spawnError); const value = await fn(); if (value) return value; await sleep(50); }
      assert.fail(description);
    };
    const port = await until('Chromium did not start', async () => (await readFile(join(scratch, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0]);
    const target = await until('Chromium page did not start', async () => {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return pages.find(page => page.type === 'page' && page.url === 'about:blank');
    });
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await once(socket, 'open');
    let next = 0;
    const pending = new Map();
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    });
    const send = (method, params) => new Promise(resolve => {
      pending.set(++next, resolve);
      socket.send(JSON.stringify({id:next, method, params}));
    });
    const evaluate = async expression => {
      const {result, error} = await send('Runtime.evaluate', {expression, returnByValue:true});
      assert.ok(!error && !result.exceptionDetails, JSON.stringify(error || result.exceptionDetails));
      return result.result.value;
    };
    const visible = selector => `document.querySelector(${JSON.stringify(selector)})?.getClientRects().length`;
    const waitFor = (selector, message) => until(message || `Expected visible ${selector}`, () => evaluate(visible(selector)));
    const click = async selector => { await waitFor(selector); await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`); };
    const text = phrase => until(`Expected visible text: ${phrase}`, () => evaluate(`document.body.innerText.includes(${JSON.stringify(phrase)})`));
    const key = async (key, windowsVirtualKeyCode) => {
      for (const type of ['keyDown', 'keyUp']) {
        const reply = await send('Input.dispatchKeyEvent', {type, key, code:key, windowsVirtualKeyCode, ...(key === 'Enter' && type === 'keyDown' && {text:'\r'})});
        assert.ifError(reply.error);
      }
    };
    await run({send, until, evaluate, visible, waitFor, click, text, key});
  } finally {
    socket?.close();
    if (browser.exitCode === null && browser.pid) { const exited = once(browser, 'exit'); browser.kill(); await exited; }
  }
}
