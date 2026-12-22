import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const dist = process.env.ROOST_TEST_DIST ? pathToFileURL(resolve(process.env.ROOST_TEST_DIST) + '/') : new URL('../dist/', import.meta.url);
const { startServer } = await import(new URL('main.js', dist));
const web = process.env.ROOST_TEST_WEB_SOURCE ? new URL('../services/server/web/', import.meta.url) : new URL('web/', dist);

const executable = process.env.ROOST_TEST_BROWSER || [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome',
].find(existsSync);
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";
const paths = new Map([['/', 'html'], ['/accounts.css', 'css'], ['/accounts.js', 'js']]);
const expectedVersion = process.env.ROOST_BUILD_VERSION || 'Development build';
const device = {id: 'test-plug', provider: 'kasa', name: '<Desk & lamp>', kind: 'plug', model: 'Test model', simulated: false, on: false, last_seen_at: '2026-12-16T16:00:00.000Z'};

test('signed-in sidebar stays put while the main pane scrolls', {timeout:30_000}, async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'roost-shell-ui-'));
  const password = 'disposable browser layout password';
  const outlets = Array.from({length:12}, (_, i) => ({key:`lamp-${i}`, address:`192.168.23.${i + 10}`,
    kind:'switch', name:`Lamp ${i}`, model:'Fixture outlet', on:false}));
  let server;
  try {
    server = await startServer({dbPath:join(scratch, 'private', 'roost.sqlite'), port:0, kasaAdapter:{
      async discover() { return outlets; },
      async read(host, key) { return outlets.find(item => item.address === host && item.key === key); },
    }});
    const post = async (path, body, status, token) => {
      const response = await fetch(`${server.url}/api/v1/${path}`, {method:'POST',
        headers:{'Content-Type':'application/json', ...(token && {Authorization:`Bearer ${token}`})}, body:JSON.stringify(body)});
      assert.equal(response.status, status, path);
      return response;
    };
    const token = (await post('auth/setup', {username:'layout-owner', password}, 201)).headers.get('X-Roost-Session');
    assert.ok(token);
    const scan = await (await post('integrations/kasa/discover', {}, 200, token)).json();
    assert.equal(scan.devices.length, outlets.length);
    await post('integrations/kasa/import', {scan_id:scan.scan_id, devices:scan.devices.map(({id}) => ({id, room:'Unassigned'}))}, 201, token);
    await withBrowser(join(scratch, 'browser'), async ({send, evaluate, until, waitFor, click, key}) => {
      const resize = (width, height) => send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor:1, mobile:false});
      const footerBounds = () => evaluate('document.querySelector(".railfoot").getBoundingClientRect().toJSON()');
      await resize(1200, 700);
      await send('Page.navigate', {url:server.url});
      await waitFor('#auth-form');
      await evaluate(`(() => { const form = document.querySelector('#auth-form'); form.elements.username.value='layout-owner'; form.elements.password.value=${JSON.stringify(password)}; form.requestSubmit(); })()`);
      await waitFor('#view .item');
      const checkHome = async () => {
        assert.deepEqual(await evaluate('[...document.querySelectorAll("#view h1, #view h2")].map(node => node.textContent)'), ['Home', 'Rooms']);
        assert.equal(await evaluate('!!document.querySelector("#view .pagehead .mono, #view .pagehead p, #view [data-open]")'), false);
        await waitFor('#view .room [data-power]');
        await waitFor('#view .room [data-refresh-device]');
      };
      await checkHome();
      assert.equal(await evaluate('!!document.querySelector(".top")'), false);
      assert.equal(await evaluate('document.querySelector(".railfoot #identity").textContent'), 'layout-owner');
      await waitFor('.railfoot [data-page=settings]');
      const footer = await footerBounds();
      assert.ok(footer.bottom <= 700 && footer.bottom > 670);
      assert.ifError((await send('Input.dispatchMouseEvent', {type:'mouseWheel', x:600, y:400, deltaX:0, deltaY:450})).error);
      await until('Wheel should scroll the main pane', () => evaluate('document.querySelector("#main").scrollTop > 0'));
      assert.equal(await evaluate('window.scrollY'), 0);
      assert.deepEqual(await footerBounds(), footer);
      await evaluate('document.querySelector("#main").focus({preventScroll:true})');
      await key('End', 35);
      await until('Keyboard should reach the last device', () => evaluate('[...document.querySelectorAll("#view .item")].at(-1).getBoundingClientRect().bottom <= innerHeight'));
      await evaluate('document.querySelector(".railfoot [data-page=settings]").focus()');
      await key('Enter', 13);
      await waitFor('.railfoot [data-page=settings][aria-current=page]');
      assert.deepEqual(await evaluate('[document.activeElement.textContent, document.querySelector("#main").scrollTop]'), ['Settings', 0]);
      await resize(820, 250);
      await evaluate('document.querySelector(".railfoot [data-page=settings]").focus()');
      const settingsBottom = () => evaluate('document.querySelector(".railfoot [data-page=settings]").getBoundingClientRect().bottom');
      assert.ok(await settingsBottom() <= 250);
      await resize(320, 650);
      await click('[data-page=home]');
      await checkHome();
      await evaluate('[...document.querySelectorAll("#view .item")].at(-1).scrollIntoView()');
      await until('Narrow layout should allow page scrolling', () => evaluate('window.scrollY > 0'));
      await evaluate('window.scrollTo(0, 0)');
      assert.ok(await settingsBottom() <= 650);
      assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
    });
  } finally {
    await server?.close();
    await rm(scratch, {recursive:true, force:true, maxRetries:10, retryDelay:100}).catch(error => {
      if (!['EBUSY','EPERM'].includes(error.code)) throw error;
    });
  }
});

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

test('owner discovers Kasa and SmartThings independently and imports reviewed devices', {timeout:40_000}, async () => {
  assert.ok(executable, 'Set ROOST_TEST_BROWSER to a Chromium executable');
  const scratch = await mkdtemp(join(tmpdir(), 'roost-ui-'));
  let added, signedIn = false, role = 'owner', conflict = true, scanCount = 0, claimed = false;
  let releaseScan, releaseImport;
  const scanGate = new Promise(resolve => { releaseScan = resolve; });
  const importGate = new Promise(resolve => { releaseImport = resolve; });
  const writes = [];
  const token = 'synthetic-roost-pat-not-a-real-token';
  const rejectedToken = 'synthetic-rejected-pat';
  const cloudDevice = {...device, id:'cloud-switch', name:'Cloud lights', provider:'smartthings', kind:'switch'};
  const garden = {...device, id:'garden', name:'Garden lights', kind:'switch'};
  let cloudConnected = false, cloudScans = 0, cloudAdded, gardenAdded, cloudConflict = true;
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
        res.end(await readFile(new URL(`accounts.${ext}`, web)));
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
      if (path === 'devices' && req.method === 'GET') return respond(200, [added, gardenAdded, cloudAdded].filter(Boolean));
      if (path === 'accounts') {
        if (role !== 'owner') return respond(403, {error:'Owner only'});
        if (req.method === 'GET') return respond(200, accounts);
        const member = {username:(await requestBody()).username, role:'member'};
        accounts.push(member);
        return respond(201, member);
      }
      if (path === 'scenes') return respond(200, []);
      if (path === 'integrations') return respond(200, {mode:'simulation', providers:[{id:'kasa', name:'TP-Link Kasa'}]});
      if (path === 'integrations/kasa/networks') return respond(200, {networks:[{id:'eth',name:'Ethernet',subnet:'192.168.1.0/24'}, {id:'iot',name:'IoT VLAN',subnet:'192.168.20.0/24'}]});
      if (path.startsWith('integrations/smartthings/') && role !== 'owner') return respond(403, {error:'Owner only'});
      if (path === 'integrations/smartthings/connection' && req.method === 'GET') return respond(200, {connected:cloudConnected});
      const body = await requestBody();
      writes.push([req.method, path, body]);
      if (path === 'integrations/smartthings/connection') {
        if (req.method === 'POST' && body?.token !== token) return respond(400, {error:`Invalid token: ${body?.token}`});
        cloudConnected = req.method === 'POST';
        return respond(200, {connected:cloudConnected});
      }
      if (path === 'integrations/smartthings/discover') {
        if (!cloudConnected) return respond(409, {error:'Connect SmartThings first.'});
        return respond(200, {scan_id:`cloud-${++cloudScans}`, devices:[{...cloudDevice, added:!!cloudAdded}, {...cloudDevice, id:'cloud-spare', name:'Cloud spare', added:false}]});
      }
      if (path === 'integrations/smartthings/import') {
        if (cloudConflict) { cloudConflict = false; return respond(409, {error:'Discovery expired'}); }
        cloudAdded = {...cloudDevice, room:body.devices[0].room};
        return respond(201, {devices:[cloudAdded]});
      }
      if (path.endsWith('/discover')) {
        if (++scanCount === 1) await scanGate;
        return respond(200, {scan_id:`fixture-scan-${scanCount}`, devices:[{id:device.id, name:device.name, kind:device.kind, model:'EP40(US)', added:!!added, group_id:'fixture-group',outlet:1},{id:garden.id,name:garden.name,kind:garden.kind,model:'EP40(US)',added:!!gardenAdded,group_id:'fixture-group',outlet:2}], expires_in_seconds:30});
      }
      if (path.endsWith('/import')) {
        if (conflict) { conflict = false; return respond(409, {error:'Discovery expired'}); }
        await importGate;
        if (body.devices[0].id === garden.id) {
          gardenAdded = {...garden, room:body.devices[0].room};
          return respond(201, {devices:[gardenAdded]});
        }
        added = {...device, room:body.devices[0].room};
        return respond(201, {devices:[added]});
      }
      if (path === 'devices/test-plug') { added.on = body.on; return respond(200, added); }
      if (path === 'devices/test-plug/refresh') { added.on = false; return respond(200, added); }
      if (path === 'devices/cloud-switch') { cloudAdded.on = body.on; return respond(200, cloudAdded); }
      if (path === 'devices/cloud-switch/refresh') { cloudAdded.on = false; return respond(200, cloudAdded); }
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
    await text('No devices yet');
    assert.deepEqual(await evaluate('[...document.querySelectorAll("#view h1, #view h2")].map(node => node.textContent)'), ['Home', 'Rooms']);
    assert.equal(await evaluate('!!document.querySelector("#view [data-open]")'), false);
    assert.equal(await evaluate('document.body.innerText.includes("Current version")'), false);
    await click('[data-page=settings]');
    await text('Current version');
    await text(expectedVersion);
    await click('[data-page=devices]');
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('.shell')).gridTemplateColumns.split(' ')[0]`), '214px');
    await waitFor('[data-open][aria-disabled=false]');
    await evaluate(`document.querySelector('[data-open]').focus()`);
    await key('Enter', 13);
    await waitFor('#wizard[open]');
    await key('Escape', 27);
    assert.equal(await evaluate('document.activeElement.hasAttribute("data-open")'), true);
    await click('[data-open]');
    assert.equal(await evaluate(visible('#local-options')), 0);
    await click('#integration summary');
    assert.deepEqual(await evaluate('[...document.querySelectorAll("[data-source]")].map(input => input.dataset.source)'), ['kasa','smartthings']);
    await evaluate(`document.querySelector('[data-source=kasa]').focus()`);
    await key(' ', 32);
    await text('legacy Kasa plugs and switches');
    assert.equal(await evaluate('document.activeElement.dataset.source'), 'kasa');
    assert.equal(await evaluate('!!document.querySelector("#wizard input[type=password]")'), false);
    await text('Checking the local network');
    await text('Automatic · All eligible networks');
    assert.equal(await evaluate('!!document.querySelector("#steps, [data-review], [data-room]")'), false);
    await until('Automatic discovery starts before changing scope', () => scanCount === 1);
    await click('#network summary');
    assert.equal(await evaluate('document.querySelector("[data-automatic]").checked'), true);
    await click('[data-network=eth]');
    await click('[data-network=iot]');
    assert.equal(await evaluate('document.querySelector("[data-automatic]").checked'), false);
    await evaluate(`document.querySelector('[data-network=iot]').focus()`);
    await key('Escape', 27);
    assert.equal(await evaluate('document.querySelector("#wizard").open && !document.querySelector("#network").open && document.activeElement === document.querySelector("#network summary")'), true);
    releaseScan();
    await waitFor('#live-kasa [data-select]');
    assert.deepEqual(await evaluate('[...document.querySelectorAll("#network-chips .chip")].map(chip => chip.textContent)'), ['Ethernet','IoT VLAN']);
    await text(device.name);
    await text('Kasa Outdoor Plug');
    assert.equal(await evaluate('document.querySelectorAll(".outlet-group [data-select]").length'),2);
    await send('Emulation.setDeviceMetricsOverride', {width:320, height:600, deviceScaleFactor:1, mobile:false});
    assert.equal(await evaluate('document.querySelector("#wizard").scrollWidth <= document.querySelector("#wizard").clientWidth'), true);
    await click('#live-kasa [data-select]');
    await text('Add 1 device');
    await click('[data-import]');
    await text('Discovery expired');
    assert.equal(await evaluate('!!document.querySelector("[data-power]")'), false);
    await click('[data-manual]');
    await click('[data-scan="manual"]');
    await text('Enter a valid IPv4 address');
    await evaluate(`document.querySelector('#address').value='192.168.1.24'; document.querySelector('#address').dispatchEvent(new Event('input', {bubbles:true}))`);
    await click('[data-scan="manual"]');
    await click('[data-select]');
    await click('[data-import]');
    await text('Adding devices…');
    await key('Escape', 27);
    assert.equal(await evaluate(`document.querySelector('#wizard').open`), true);
    assert.equal(await evaluate('!!document.querySelector("[data-power]")'), false);
    releaseImport();
    await waitFor('[data-power]');
    await click('[data-page=home]');
    await text('Unassigned');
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
      ['POST','integrations/kasa/discover',{network_ids:['eth','iot']}],
      ['POST','integrations/kasa/import',{scan_id:'fixture-scan-2',devices:[{id:device.id,room:'Unassigned'}]}],
      ['POST','integrations/kasa/discover',{address:'192.168.1.24'}],
      ['POST','integrations/kasa/import',{scan_id:'fixture-scan-3',devices:[{id:device.id,room:'Unassigned'}]}],
      ['PATCH','devices/test-plug',{on:true}],
      ['POST','devices/test-plug/refresh',undefined],
    ]);
    const smartStart = writes.length;
    await click('[data-page=devices]');
    await click('[data-open]');
    await click('#integration summary');
    await evaluate('document.querySelector("[data-source=smartthings]").focus()');
    await key(' ', 32);
    await waitFor('#smartthings-token');
    assert.equal(await evaluate('document.activeElement.dataset.source'), 'smartthings');
    assert.equal(await evaluate(visible('#local-options')), 0);
    assert.equal(cloudScans, 0);
    await text('24 hours');
    await text('restart');
    assert.deepEqual(await evaluate('((input) => [input.type, input.autocomplete, input.labels.length])(document.querySelector("#smartthings-token"))'), ['password','off',1]);
    const submitToken = value => evaluate(`document.querySelector('#smartthings-token').value=${JSON.stringify(value)}; document.querySelector('[data-smartthings-form]').requestSubmit()`);
    await submitToken(rejectedToken);
    await text('Could not connect to SmartThings');
    assert.equal(await evaluate(`document.querySelector('#smartthings-token').value === '' && !document.documentElement.outerHTML.includes(${JSON.stringify(rejectedToken)})`), true);
    await submitToken(token);
    await waitFor('#live-smartthings [data-select=cloud-switch]');
    assert.equal(await evaluate(`!document.documentElement.outerHTML.includes(${JSON.stringify(token)}) && localStorage.length + sessionStorage.length === 0`), true);
    assert.equal(await evaluate('document.querySelector("#wizard").scrollWidth <= document.querySelector("#wizard").clientWidth'), true);
    await click('#live-smartthings [data-select=cloud-switch]');
    await click('#integration summary');
    await click('[data-source=kasa]');
    await waitFor('#live-kasa [data-select=garden]');
    await click('#network summary');
    await click('[data-network=eth]');
    await waitFor('#live-kasa [data-select=garden]');
    assert.equal(await evaluate('document.querySelector("[data-select=cloud-switch]").checked'), true);
    assert.equal(cloudScans, 1);
    await click('#live-kasa [data-select=garden]');
    await click('[data-import]');
    await text('Added 1 device. Samsung SmartThings: Discovery expired');
    assert.equal(await evaluate('document.querySelector("[data-select=garden]").disabled && !document.querySelector("[data-select=cloud-switch]")'), true);
    await click('[data-rescan=smartthings]');
    await click('[data-select=cloud-switch]');
    await click('[data-import]');
    await waitFor('[data-power=cloud-switch]');
    await text('Samsung SmartThings');
    await click('[data-power=cloud-switch]');
    await until('SmartThings power is confirmed', () => evaluate('document.querySelector("[data-power=cloud-switch]").getAttribute("aria-pressed") === "true"'));
    await click('[data-refresh-device=cloud-switch]');
    await until('SmartThings refresh reports external state', () => evaluate('document.querySelector("[data-power=cloud-switch]").getAttribute("aria-pressed") === "false"'));
    await click('[data-open]');
    await click('#integration summary');
    await click('[data-source=smartthings]');
    await waitFor('#live-smartthings [data-select=cloud-switch]:disabled');
    await click('[data-smartthings-disconnect]');
    await waitFor('#smartthings-token');
    assert.equal(await evaluate('!!document.querySelector("#live-smartthings [data-select]")'), false);
    assert.equal(cloudConnected, false);
    await key('Escape', 27);
    assert.deepEqual(writes.slice(smartStart).filter(([, path]) => path.includes('smartthings') || path.includes('cloud-switch')), [
      ['POST','integrations/smartthings/connection',{token:rejectedToken}],
      ['POST','integrations/smartthings/connection',{token}],
      ['POST','integrations/smartthings/discover',{}],
      ['POST','integrations/smartthings/import',{scan_id:'cloud-1',devices:[{id:cloudDevice.id,room:'Unassigned'}]}],
      ['POST','integrations/smartthings/discover',{}],
      ['POST','integrations/smartthings/import',{scan_id:'cloud-2',devices:[{id:cloudDevice.id,room:'Unassigned'}]}],
      ['PATCH','devices/cloud-switch',{on:true}],
      ['POST','devices/cloud-switch/refresh',undefined],
      ['POST','integrations/smartthings/discover',{}],
      ['DELETE','integrations/smartthings/connection',undefined],
    ]);
    await click('[data-page=settings]');
    await text('2 connected devices');
    await text(expectedVersion);
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
    await click('[data-tab=household]');
    await click('#member-details summary');
    await evaluate(`document.querySelector('#member-user').value='new-member'; document.querySelector('#member-form [name=password]').value='sample-passphrase'; document.querySelector('#member-form').requestSubmit()`);
    await text('new-member · Member');
    await click('#sign-out');
    await signIn();
    await waitFor('[data-power]');
    await click('[data-page=devices]');
    assert.equal(await evaluate('!!document.querySelector("[data-open]")'), false);
    await click('[data-page=settings]');
    assert.equal(await evaluate('!!document.querySelector("[data-smartthings-form], [data-smartthings-disconnect]")'), false);
    assert.equal(await evaluate('!!document.querySelector("[data-tab=access]")'), false);
    await click('[data-tab=household]');
    await text('Only the owner can add household members.');
    await text(expectedVersion);
    assert.equal(await evaluate(visible('#member-details summary')), 0);
    assert.equal(await evaluate('localStorage.length + sessionStorage.length'), 0);
    role = 'owner';
    const unsafeOrigin = `http://roost-ui.invalid:${server.address().port}`;
    const postCount = writes.length;
    await send('Page.navigate', {url:unsafeOrigin});
    await signIn();
    assert.equal(await evaluate('location.origin'), unsafeOrigin);
    await click('[data-page=devices]');
    await waitFor('[data-open][aria-disabled=false]');
    await click('[data-open]');
    await click('#integration summary');
    await click('[data-source=smartthings]');
    await text('Open Roost over HTTPS');
    assert.equal(await evaluate('!!document.querySelector("#smartthings-token")'), false);
    assert.equal(writes.length, postCount);
  }, ['--host-resolver-rules=MAP roost-ui.invalid 127.0.0.1', '--no-proxy-server']).finally(async () => {
    releaseScan();
    releaseImport();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(scratch, {recursive:true, force:true, maxRetries:10, retryDelay:100}).catch(error => {
      if (!['EBUSY','EPERM'].includes(error.code)) throw error;
    });
  });
});

test('compiled Roost lists and enrolls SmartThings over its real listener', {timeout:30_000}, async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'roost-smartthings-ui-'));
  const password = 'disposable Browser SmartThings password';
  const token = 'synthetic-smartthings-browser-token';
  const ids = ['1b2feeab-1cbd-4b31-a47a-9977dfcbf914', '072ce776-4626-4b99-b8da-a823f94c7e75'];
  const leaf = (id, label) => ({deviceId:id, label, name:'Fixture', deviceTypeName:'Test plug', components:[{id:'main', capabilities:[{id:'switch', version:1}]}]});
  const items = [leaf(ids[0], 'Cloud desk lamp'), leaf(ids[1], 'Cloud spare lamp')];
  const outboundCalls = [];
  const commandBodies = [];
  let power = 'off';
  let releaseConnect, releaseDiscover;
  const connectGate = new Promise(resolve => { releaseConnect = resolve; });
  const discoverGate = new Promise(resolve => { releaseDiscover = resolve; });
  const dbPath = join(scratch, 'private', 'roost.sqlite');
  const options = {dbPath, port:0, smartThingsFetch:async (url, init) => {
    assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${token}`);
    assert.equal(init.redirect, 'error');
    const target = new URL(url);
    assert.equal(target.origin, 'https://api.smartthings.com');
    outboundCalls.push([init.method, target.pathname + target.search]);
    if (target.pathname === '/v1/devices') {
      await (outboundCalls.length === 1 ? connectGate : discoverGate);
      return Response.json({items});
    }
    if (target.pathname === `/v1/devices/${ids[0]}`) return Response.json(items[0]);
    if (target.pathname === `/v1/devices/${ids[0]}/components/main/capabilities/switch/status`) return Response.json({switch:{value:power,timestamp:new Date().toISOString()}});
    if (target.pathname === `/v1/devices/${ids[0]}/commands` && init.method === 'POST') {
      const body = JSON.parse(init.body);
      commandBodies.push(body);
      power = body.commands[0].command;
      return Response.json({results:[{id:'synthetic-command', status:'ACCEPTED'}]});
    }
    throw new Error('Unexpected synthetic SmartThings request');
  }};
  let server;
  try {
    server = await startServer(options);
    await withBrowser(join(scratch, 'browser'), async ({send, until, evaluate, waitFor, click, text}) => {
      const signIn = async () => {
        await waitFor('#auth-form');
        await evaluate(`(() => { const form = document.querySelector('#auth-form'); form.elements.username.value='owner'; form.elements.password.value=${JSON.stringify(password)}; form.requestSubmit(); })()`);
        await waitFor('[data-page=home][aria-current=page]');
      };
      const select = async () => {
        await click('[data-page=devices]');
        await waitFor('[data-open][aria-disabled=false]');
        await click('[data-open]');
        await click('#integration summary');
        await click('[data-source=smartthings]');
      };
      await send('Page.navigate', {url:server.url});
      await signIn();
      await select();
      await waitFor('#smartthings-token');
      await evaluate(`document.querySelector('#smartthings-token').value=${JSON.stringify(token)}; document.querySelector('[data-smartthings-form]').requestSubmit()`);
      await until('Token validation reaches synthetic transport', () => outboundCalls.length === 1);
      await text('Checking SmartThings connection');
      assert.equal(await evaluate('!!document.querySelector("#smartthings-token, [data-select]")'), false);
      releaseConnect();
      await until('Device list reaches synthetic transport', () => outboundCalls.length === 2);
      await text('Checking SmartThings…');
      assert.equal(await evaluate('!!document.querySelector("[data-select]")'), false);
      releaseDiscover();
      await text('Cloud spare lamp');
      await click('#live-smartthings [data-select]');
      await click('[data-import]');
      await waitFor('[data-power]');
      await text('Unassigned');
      await text('Cloud desk lamp');
      assert.equal(await evaluate('document.querySelectorAll("[data-power]").length'), 1);
      await click('[data-power]');
      await waitFor('[data-power][aria-pressed=true]');
      assert.deepEqual(commandBodies, [{commands:[{component:'main', capability:'switch', command:'on', arguments:[]}]}]);
      power = 'off';
      await click('[data-refresh-device]');
      await waitFor('[data-power][aria-pressed=false]');
      assert.equal(commandBodies.length, 1);
      await server.close();
      server = undefined;
      assert.equal((await readFile(dbPath)).includes(token), false);
      const calls = outboundCalls.length;
      server = await startServer(options);
      await send('Page.navigate', {url:server.url});
      await signIn();
      await text('Cloud desk lamp');
      await select();
      await waitFor('#smartthings-token');
      assert.equal(outboundCalls.length, calls);
    });
  } finally {
    releaseConnect();
    releaseDiscover();
    await server?.close();
    await rm(scratch, {recursive:true, force:true, maxRetries:10, retryDelay:100}).catch(error => {
      if (!['EBUSY','EPERM'].includes(error.code)) throw error;
    });
  }
});

test('owner manages disconnected devices in Chromium without replaying removal on readback retry', {timeout:35_000}, async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'roost-device-management-ui-'));
  const password = 'disposable Browser device management password';
  const names = ['Abandoned <plug>', 'Hall plug', 'Spare plug'];
  const items = names.map((label, index) => ({deviceId:`1b2feeab-1cbd-4b31-a47a-9977dfcbf91${index}`, label,
    name:'Fixture', deviceTypeName:'Test plug', components:[{id:'main', capabilities:[{id:'switch', version:1}]}]}));
  let providerCalls = 0, server;
  try {
    server = await startServer({port:0, dbPath:join(scratch, 'private', 'roost.sqlite'), smartThingsFetch:async input => {
      providerCalls++;
      const path = new URL(input).pathname;
      if (path === '/v1/devices') return Response.json({items});
      if (path.endsWith('/status')) return Response.json({switch:{value:'off', timestamp:new Date().toISOString()}});
      const item = items.find(item => path === `/v1/devices/${item.deviceId}`);
      assert.ok(item, `Unexpected fixture transport call: ${path}`);
      return Response.json(item);
    }});
    let owner;
    const api = async (path, status, method = 'GET', body) => {
      const response = await fetch(`${server.url}/api/v1/${path}`, {method, signal:AbortSignal.timeout(5000),
        headers:{...(owner && {Authorization:`Bearer ${owner}`}), ...(body && {'Content-Type':'application/json'})},
        ...(body && {body:JSON.stringify(body)})});
      assert.equal(response.status, status, `${method} ${path}`);
      return response;
    };
    owner = (await api('auth/setup', 201, 'POST', {username:'owner', password})).headers.get('X-Roost-Session');
    await api('accounts', 201, 'POST', {username:'member', password});
    const connection = 'integrations/smartthings/connection';
    await api(connection, 200, 'POST', {token:'synthetic-device-management-token'});
    const scan = await (await api('integrations/smartthings/discover', 200, 'POST', {})).json();
    const deviceIds = names.map(name => scan.devices.find(device => device.name === name).id);
    const [target, hall, spare] = deviceIds;
    await api('integrations/smartthings/import', 201, 'POST', {scan_id:scan.scan_id, devices:deviceIds.map(id => ({id,room:'Unassigned'}))});
    const rule = await (await api('automations', 201, 'POST', {device_ids:deviceIds, enabled:false, virtual_device_name:'Grouped outlets'})).json();
    await api(connection, 200, 'DELETE');
    const callsBeforeManagement = providerCalls;
    const list = path => api(path, 200).then(response => response.json());
    const launch = id => `[data-manage-device="${id}"]`;
    const dialog = '#device-dialog[open]';
    await withBrowser(join(scratch, 'browser'), async ({send, evaluate, until, waitFor, click, text, key}) => {
      const signIn = async username => {
        await waitFor('#auth-form');
        await evaluate(`(() => { const form = document.querySelector('#auth-form'); form.elements.username.value=${JSON.stringify(username)}; form.elements.password.value=${JSON.stringify(password)}; form.requestSubmit(); })()`);
        await waitFor('#shell');
      };
      const focused = selector => evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`);
      const closed = () => until('Device dialog closed', () => evaluate(`!document.querySelector(${JSON.stringify(dialog)})`));
      await send('Page.navigate', {url:server.url});
      await signIn('owner');
      await text(names[0]);
      assert.equal(await evaluate('!!document.querySelector("[data-manage-device]")'), false, 'Home has no device management');
      await click('[data-page=devices]');
      await waitFor(launch(target), 'Owner can manage the enrolled, disconnected SmartThings plug');
      await waitFor(launch(rule.virtual_device_id), 'Owner can also manage the group’s virtual switch');

      // Corrupt only the acknowledgement or readback, after the real listener has answered.
      await evaluate(`(() => {
        const fetch = window.fetch;
        window.deviceWrites = [];
        window.fetch = async (path, init) => {
          if (path.startsWith('/api/v1/devices/') && ['PUT', 'DELETE'].includes(init.method)) {
            deviceWrites.push([init.method, path, init.body ? JSON.parse(init.body) : null]);
          }
          const response = await fetch(path, init);
          if (path.endsWith('/name') && init.method === 'PUT' && response.ok) {
            return Response.json({...await response.json(), id:${JSON.stringify(hall)}});
          }
          if (path === '/api/v1/automations' && window.failRulesRead) {
            return Response.json({error:'Fixture read failed'}, {status:503});
          }
          return response;
        };
      })()`);
      await send('Emulation.setDeviceMetricsOverride', {width:320, height:650, deviceScaleFactor:1, mobile:false});
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(launch(target))}).closest('.item').querySelector('.itemtext').clientWidth >= 130`), true,
        'The device name keeps a readable column beside narrow-screen controls');
      await evaluate(`document.querySelector(${JSON.stringify(launch(target))}).focus()`);
      await key('Enter', 13);
      await click('[data-remove-device]');
      await text(`Remove ${names[0]}?`);
      await text('fewer than two devices');
      assert.match(await evaluate('document.querySelector("#remove-device-description").textContent'), /won’t change its power or remove it from Samsung SmartThings/);
      assert.equal(await evaluate('document.querySelector("#device-dialog").scrollWidth <= document.querySelector("#device-dialog").clientWidth'), true);
      assert.equal(await focused('[data-cancel-device]'), true);
      await key('Escape', 27);
      await closed();
      assert.equal(await focused(launch(target)), true);
      await click(launch(target));
      await click('[data-remove-device]');
      await click('[data-cancel-device]');
      await closed();
      assert.equal(await focused(launch(target)), true);
      assert.deepEqual(await evaluate('deviceWrites'), []);

      await click(launch(target));
      await click('[data-rename-device]');
      assert.equal(await focused('#device-name'), true);
      await evaluate(`document.querySelector('#device-name').value=${JSON.stringify('é'.repeat(61))}`);
      await key('Enter', 13);
      await text('120 UTF-8 bytes');
      assert.deepEqual(await evaluate('deviceWrites'), []);
      const renamed = 'Reading lamp';
      await evaluate(`document.querySelector('#device-name').value=${JSON.stringify('\u0085  Reading lamp  \u0085')}`);
      await key('Enter', 13);
      await text('did not match this device');
      await click('[data-check-device]');
      await closed();
      assert.equal(await focused(launch(target)), true);
      await text(renamed);
      assert.equal((await list('devices')).find(device => device.id === target).name, renamed);
      assert.equal((await list('devices')).find(device => device.id === hall).name, names[1]);

      const remove = async (id, keyboard = false) => {
        await click(launch(id));
        await click('[data-remove-device]');
        if (keyboard) {
          assert.equal(await focused('[data-cancel-device]'), true);
          await key('Tab', 9);
          assert.equal(await focused('[data-confirm-device]'), true);
          await key('Enter', 13);
        } else await click('[data-confirm-device]');
      };
      await evaluate('window.failRulesRead = true');
      await remove(target, true);
      await text('Fixture read failed');
      assert.ok((await list('devices')).every(device => device.id !== target));
      await evaluate('window.failRulesRead = false');
      await click('[data-check-device]');
      await closed();
      assert.equal(await evaluate('document.activeElement.textContent'), 'Unassigned');
      assert.equal(await evaluate('!!document.querySelector("#home-status:not(:empty)")'), false);
      await click('[data-page=automations]');
      await text('Virtual device: Grouped outlets');
      assert.deepEqual((await list('automations'))[0], {...rule, device_ids:deviceIds.slice(1)});
      await click('[data-page=devices]');
      await remove(hall);
      await closed();
      assert.equal(await focused(launch(hall)), false);
      assert.equal(await evaluate('!!document.querySelector(".virtual-device")'), false);
      assert.deepEqual(await list('automations'), []);
      assert.deepEqual((await list('devices')).map(device => device.id), [spare]);
      assert.deepEqual(await evaluate('deviceWrites'), [
        ['PUT', `/api/v1/devices/${target}/name`, {name:renamed}],
        ['DELETE', `/api/v1/devices/${target}`, null],
        ['DELETE', `/api/v1/devices/${hall}`, null],
      ]);
      await click('[data-page=settings]');
      await click('[data-tab=household]');
      await click('#sign-out');
      await signIn('member');
      await click('[data-page=devices]');
      await text(names[2]);
      assert.equal(await evaluate('!!document.querySelector("[data-manage-device]")'), false);
      assert.equal(providerCalls, callsBeforeManagement, 'Management must not contact the vendor');
    });
  } finally {
    await server?.close();
    await rm(scratch, {recursive:true, force:true, maxRetries:10, retryDelay:100}).catch(error => {
      if (!['EBUSY','EPERM'].includes(error.code)) throw error;
    });
  }
});

test('Automations editor preserves fuzzy-filtered selections and verifies writes in Chromium', {timeout:30_000}, async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'roost-automations-ui-'));
  const fixture = [
    {...device, id:'hall', name:'Hall switch', kind:'switch', room:'Éntry'},
    {...device, id:'stairs', name:'Stair switch', kind:'switch'},
    {...device, id:'landing', name:'Landing light', kind:'light'},
    {...device, id:'desk', name:'Desk switch', kind:'switch'},
    {...device, id:'sensor', name:'Door sensor', kind:'sensor'},
    {...device, id:'preview', name:'Preview plug', simulated:true},
    {...device, id:'other-power', name:'Other virtual', kind:'switch', provider:'roost', virtual:true},
  ];
  const existing = {id:'existing', device_ids:['landing','desk'], enabled:false, virtual_device_name:null, virtual_device_id:null};
  let role = 'owner', rule, virtualOn, omitReadback = true;
  const writes = [];
  const server = createServer(async (req, res) => {
    const reply = (status, data, headers = {}) => res.writeHead(status, {'Content-Type':'application/json', ...headers}).end(JSON.stringify(data));
    try {
      if (paths.has(req.url)) {
        const ext = paths.get(req.url);
        const asset = await readFile(new URL(`accounts.${ext}`, web));
        return res.writeHead(200, {'Content-Type':`text/${ext === 'js' ? 'javascript' : ext}`, 'Content-Security-Policy':csp}).end(asset);
      }
      const path = req.url.slice('/api/v1/'.length);
      if (path === 'auth/sign-in') return reply(200, {}, {'X-Roost-Session':'automation-session'});
      if (path === 'auth/setup') return reply(200, {needs_setup:false});
      if (req.headers.authorization !== 'Bearer automation-session') return reply(401, {error:'Sign in required'});
      if (path === 'auth/session') return reply(200, {role, username:'test-user'});
      if (path === 'auth/sign-out') { role = 'member'; return res.writeHead(204).end(); }
      if (path === 'accounts' || path === 'scenes') return reply(200, []);
      const virtual = () => ({...device, id:'virtual-power', name:rule.virtual_device_name,
        kind:'switch', provider:'roost', virtual:true, on:virtualOn, reachable:rule.enabled && virtualOn !== undefined});
      if (req.method === 'GET') {
        if (path === 'devices') return reply(200, [...fixture, ...(rule?.virtual_device_id ? [virtual()] : [])]);
        if (path === 'automations') return reply(200, [existing, ...(rule ? [omitReadback ? {...rule, id:'wrong-id'} : rule] : [])]);
      } else {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const payload = JSON.parse(Buffer.concat(chunks).toString());
        writes.push([req.method, path, payload]);
        if (path === 'devices/virtual-power' && req.method === 'PATCH' && rule?.enabled) {
          virtualOn = payload.on;
          return reply(200, virtual());
        }
        if (role === 'owner' && ((req.method === 'POST' && path === 'automations') || (req.method === 'PUT' && path === 'automations/new-rule'))) {
          rule = {id:'new-rule', ...payload, virtual_device_id:payload.virtual_device_name ? 'virtual-power' : null};
          return reply(req.method === 'POST' ? 201 : 200, rule);
        }
      }
      return reply(404, {error:'Unexpected fixture request'});
    } catch (error) { return reply(500, {error:error.message}); }
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await withBrowser(join(scratch, 'browser'), async ({send, until, evaluate, waitFor, click, text, key}) => {
      const signIn = async () => {
        await waitFor('#auth-form');
        await evaluate(`(() => { const form = document.querySelector('#auth-form'); form.elements.username.value='test-user'; form.elements.password.value='disposable browser password'; form.requestSubmit(); })()`);
        await waitFor('#shell');
      };
      const fill = (selector, value) => evaluate(`(() => { const input = document.querySelector(${JSON.stringify(selector)}); input.focus(); input.value=${JSON.stringify(value)}; input.dispatchEvent(new Event('input', {bubbles:true})); })()`);
      await send('Page.navigate', {url:`http://127.0.0.1:${server.address().port}`});
      await signIn();
      await click('[data-page=automations]');
      await click('[data-new-automation][aria-disabled=false]');
      await text('Sync devices');
      assert.equal(await evaluate('document.activeElement.textContent'), 'Sync devices');
      assert.equal(await evaluate(`document.querySelectorAll('#automation-form input:not([type=checkbox])').length`), 2);
      assert.equal(await evaluate(`document.querySelector('#virtual-name').placeholder`), 'Virtual device name');
      assert.equal(await evaluate(`document.querySelector('#virtual-name').getClientRects().length`), 0);
      await send('Emulation.setDeviceMetricsOverride', {width:320, height:650, deviceScaleFactor:1, mobile:false});
      assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
      assert.equal(await evaluate(`(() => { const a = document.querySelector('.device-heading').children; return Math.abs(a[0].getBoundingClientRect().top-a[1].getBoundingClientRect().top) < 5; })()`), true);
      assert.deepEqual(await evaluate(`[...document.querySelectorAll('[name=devices]')].map(input => input.value)`), ['hall','stairs']);
      await fill('#device-filter', 'entry swtich');
      assert.deepEqual(await evaluate(`[...document.querySelectorAll('.device-option:not([hidden]) mark')].map(mark => mark.textContent)`), ['switch','Éntry','switch']);
      await click('[name=devices][value=hall]');
      await fill('#device-filter', 'stair');
      await key('Enter', 13);
      assert.deepEqual(writes, []);
      await click('[name=devices][value=stairs]');
      await text('2 selected');
      await fill('#device-filter', 'no results here');
      await text('No matching devices.');
      await text('2 selected');
      await click('#create-virtual');
      await fill('#virtual-name', 'Hall & Stairs');
      await click('[data-save-automation]');
      await waitFor('[data-check-automation]');
      assert.deepEqual(writes, [['POST','automations',{device_ids:['hall','stairs'], enabled:true, virtual_device_name:'Hall & Stairs'}]]);
      await text('Sync devices');
      await text('Could not confirm the automation change');
      omitReadback = false;
      await click('[data-check-automation]');
      await text('Virtual device: Hall & Stairs');
      assert.equal(writes.length, 1);
      await click('[data-toggle-automation="new-rule"]');
      await until('Pause reflected in the exact row', () => evaluate(`document.querySelector('[data-toggle-automation="new-rule"]').textContent === 'Resume'`));
      await click('[data-toggle-automation="new-rule"]');
      await until('Resume reflected in the exact row', () => evaluate(`document.querySelector('[data-toggle-automation="new-rule"]').textContent === 'Pause'`));
      await click('[data-edit-automation="new-rule"]');
      await text('Edit device sync');
      await text('2 selected');
      await fill('#virtual-name', 'Hall controls');
      await click('[data-save-automation]');
      await text('Virtual device: Hall controls');
      await click('[data-page=settings]');
      await click('[data-tab=household]');
      await click('#sign-out');
      await signIn();
      await click('[data-page=automations]');
      await text('Virtual device: Hall controls');
      assert.equal(await evaluate('!!document.querySelector("[data-new-automation], [data-edit-automation], [data-toggle-automation]")'), false);
      await click('[data-page=devices]');
      await text('Unknown · Not confirmed');
      await waitFor('[data-power="virtual-power"][data-on=true][aria-disabled=false]');
      await click('[data-power="virtual-power"][data-on=false]');
      await text('Confirmed off');
      assert.deepEqual(writes.at(-1), ['PATCH','devices/virtual-power',{on:false}]);
    });
  } finally {
    if (server.listening) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    await rm(scratch, {recursive:true, force:true, maxRetries:10, retryDelay:100}).catch(error => {
      if (!['EBUSY','EPERM'].includes(error.code)) throw error;
    });
  }
});

test('compiled Roost creates device sync and confirms virtual power in Chromium', {timeout:30_000}, async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'roost-live-sync-ui-'));
  const password = 'disposable browser switch sync password';
  const outlets = [1, 2].map(outlet => ({
    key:`outlet-${outlet}`, parentKey:'sync-parent', address:'192.168.23.3', outlet,
    kind:'switch', name:`Fixture switch ${outlet}`, model:'Fixture outlet', on:false,
  }));
  const powerWrites = [];
  const lookup = (host, key) => {
    const item = outlets.find(item => item.key === key);
    assert.equal(host, item?.address);
    return item;
  };
  let server;
  try {
    server = await startServer({port:0, dbPath:join(scratch, 'private', 'roost.sqlite'), kasaAdapter:{
      async discover() { return outlets.map(item => ({...item})); },
      async read(host, key) { return {...lookup(host, key)}; },
      async power(host, key, on) {
        const item = lookup(host, key);
        item.on = on;
        powerWrites.push([key, on]);
        return {...item};
      },
    }});
    const api = async (path, status, {method = 'GET', token, body} = {}) => {
      const response = await fetch(`${server.url}/api/v1/${path}`, {method, signal:AbortSignal.timeout(5000),
        headers:{...(token && {Authorization:`Bearer ${token}`}), ...(body && {'Content-Type':'application/json'})},
        ...(body && {body:JSON.stringify(body)})});
      assert.equal(response.status, status, `${method} ${path}`);
      return response;
    };
    const owner = (await api('auth/setup', 201, {method:'POST', body:{username:'owner', password}})).headers.get('X-Roost-Session');
    assert.ok(owner);
    await api('accounts', 201, {method:'POST', token:owner, body:{username:'member', password}});
    const scan = await (await api('integrations/kasa/discover', 200, {method:'POST', token:owner, body:{}})).json();
    const device_ids = scan.devices.map(device => device.id);
    assert.equal(device_ids.length, 2);
    await api('integrations/kasa/import', 201, {method:'POST', token:owner,
      body:{scan_id:scan.scan_id, devices:device_ids.map(id => ({id, room:'Unassigned'}))}});
    const rules = async () => (await api('automations', 200, {token:owner})).json();
    await withBrowser(join(scratch, 'browser'), async ({send, evaluate, until, waitFor, click, text, key}) => {
      const signIn = async username => {
        await waitFor('#auth-form');
        await evaluate(`(() => { const form = document.querySelector('#auth-form'); form.elements.username.value=${JSON.stringify(username)}; form.elements.password.value=${JSON.stringify(password)}; form.requestSubmit(); })()`);
        await waitFor('#shell');
      };
      const signOut = async () => {
        await click('[data-page=settings]');
        await click('[data-tab=household]');
        await click('#sign-out');
      };
      await send('Page.navigate', {url:server.url});
      await signIn('owner');
      await click('[data-page=automations]');
      await text('No automations yet');
      await click('[data-new-automation][aria-disabled=false]');
      for (const id of device_ids) await click(`[name=devices][value="${id}"]`);
      await click('#create-virtual');
      await evaluate(`(() => { const input = document.querySelector('#virtual-name'); input.focus(); input.value='All fixture switches'; input.dispatchEvent(new Event('input', {bubbles:true})); })()`);
      await key('Enter', 13);
      await text('Virtual device: All fixture switches');
      const [rule] = await rules();
      assert.ok(rule.id && rule.virtual_device_id);
      assert.deepEqual([...rule.device_ids].sort(), [...device_ids].sort());
      assert.deepEqual(powerWrites, []);
      await signOut();
      await signIn('member');
      await click('[data-page=automations]');
      await text('Virtual device: All fixture switches');
      assert.equal(await evaluate('!!document.querySelector("[data-new-automation], [data-toggle-automation], [data-edit-automation]")'), false);
      await click('[data-page=devices]');
      const power = `[data-power="${rule.virtual_device_id}"][data-on=true][aria-disabled=false]`;
      const menu = `[data-manage-device="${rule.virtual_device_id}"]`;
      await waitFor(power);
      assert.equal(await evaluate(`!!document.querySelector(${JSON.stringify(menu)})`), false);
      await evaluate(`document.querySelector(${JSON.stringify(power)}).focus()`);
      await key('Enter', 13);
      await text('Confirmed on');
      assert.equal(await evaluate('document.activeElement.dataset.on'), 'true');
      assert.deepEqual(powerWrites, [['outlet-1', true], ['outlet-2', true]]);
      await signOut();
      await signIn('owner');
      await click('[data-page=automations]');
      await click(`[data-toggle-automation="${rule.id}"][aria-disabled=false]`);
      await text('Paused');
      assert.equal((await rules())[0].enabled, false);
      await click('[data-page=devices]');
      await waitFor(`[data-power="${rule.virtual_device_id}"][data-on=true][aria-disabled=true]`);
      await click(menu);
      await click('[data-edit-virtual-group]');
      await waitFor('#virtual-name');
      assert.equal(await evaluate('document.querySelector("#virtual-name").value'), 'All fixture switches');
      await click('[data-cancel-automation]');
      await click('[data-page=devices]');
      await click(menu);
      await click('[data-rename-device]');
      await evaluate('document.querySelector("#device-name").value = "New virtual name"');
      await click('[data-confirm-device]');
      await text('New virtual name');
      assert.equal(await evaluate('document.activeElement.dataset.manageDevice'), rule.virtual_device_id);
      assert.deepEqual(await rules(), [{...rule, enabled:false, virtual_device_name:'New virtual name'}]);
      await click('[data-page=automations]');
      await click(`[data-toggle-automation="${rule.id}"][aria-disabled=false]`);
      await until('Sync group should be enabled', async () => (await rules())[0].enabled);
      await waitFor(`[data-toggle-automation="${rule.id}"][aria-disabled=false]`);
      await click('[data-page=devices]');
      await click(`${menu}[aria-disabled=false]`);
      await click('[data-remove-device]');
      assert.equal(await evaluate('document.querySelector("#remove-device-description").textContent.includes("sync group and its physical devices stay")'), true);
      await key('Escape', 27);
      assert.equal((await rules())[0].virtual_device_id, rule.virtual_device_id);
      await click(menu);
      await click('[data-remove-device]');
      await click('[data-confirm-device]');
      await until('Virtual device should disappear after verified removal', () => evaluate('!document.querySelector(".virtual-device") && !document.querySelector("#device-dialog").open'));
      assert.deepEqual(await rules(), [{...rule, enabled:true, virtual_device_name:null, virtual_device_id:null}]);
      assert.deepEqual(powerWrites, [['outlet-1', true], ['outlet-2', true]]);
      await api(`devices/${device_ids[0]}`, 200, {method:'PATCH', token:owner, body:{on:false}});
      assert.deepEqual(powerWrites.slice(2).sort(), [['outlet-1', false], ['outlet-2', false]]);
    });
  } finally {
    await server?.close();
    await rm(scratch, {recursive:true, force:true, maxRetries:10, retryDelay:100}).catch(error => {
      if (!['EBUSY','EPERM'].includes(error.code)) throw error;
    });
  }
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
        const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : '';
        const reply = await send('Input.dispatchKeyEvent', {type, key, code:key === ' ' ? 'Space' : key, windowsVirtualKeyCode, ...(text && type === 'keyDown' && {text})});
        assert.ifError(reply.error);
      }
    };
    await run({send, until, evaluate, visible, waitFor, click, text, key});
  } finally {
    socket?.close();
    if (browser.exitCode === null && browser.pid) { const exited = once(browser, 'exit'); browser.kill(); await exited; }
  }
}
