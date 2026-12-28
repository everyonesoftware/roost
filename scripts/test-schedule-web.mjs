// Exercises the shipped dashboard against a deterministic HTTP contract fixture. No hardware.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const executable = process.env.ROOST_TEST_BROWSER || [
  'C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium',
].find(existsSync);
const web = new URL('../services/server/web/', import.meta.url);
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";
const scratch = process.env.ROOST_TEST_TMP ?? tmpdir();
await mkdir(scratch, {recursive:true});

async function until(description, fn) {
  for (let i = 0; i < 100; i++) { const value = await fn(); if (value) return value; await sleep(50); }
  assert.fail(description);
}

async function drive(dir, run, externalPort) {
  assert.ok(executable || externalPort, 'Set ROOST_TEST_BROWSER to Chromium');
  const browser = externalPort ? null : spawn(executable, ['--headless=new', '--disable-gpu', '--disable-background-networking', '--no-first-run', '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${dir}`, 'about:blank'], {stdio:'ignore'});
  let socket;
  try {
    const port = externalPort || await until('Chromium did not start', async () => (await readFile(join(dir, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0]);
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    socket = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl);
    await once(socket, 'open');
    let id = 0;
    const replies = new Map();
    socket.addEventListener('message', ({data}) => {
      const reply = JSON.parse(data);
      replies.get(reply.id)?.(reply);
      replies.delete(reply.id);
    });
    const send = (method, params) => new Promise(resolve => {
      replies.set(++id, resolve);
      socket.send(JSON.stringify({id, method, params}));
    });
    const evaluate = async expression => {
      const {result, error} = await send('Runtime.evaluate', {expression, returnByValue:true});
      assert.ok(!error && !result.exceptionDetails, JSON.stringify(error || result.exceptionDetails));
      return result.result.value;
    };
    const query = s => `document.querySelector(${JSON.stringify(s)})`;
    const visible = s => until(`Expected visible ${s}`, () => evaluate(`${query(s)}?.getClientRects().length`));
    const click = async s => { await visible(s); await evaluate(`${query(s)}.click()`); };
    const fill = (s, value) => evaluate(`(() => {const input = ${query(s)}; input.value = ${JSON.stringify(value)}; input.dispatchEvent(new Event('input',{bubbles:true})); input.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    const key = async (key, windowsVirtualKeyCode) => {
      for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', {type, key, code:key, windowsVirtualKeyCode});
    };
    const text = phrase => until(`Expected text: ${phrase}`, () => evaluate(`document.body.innerText.includes(${JSON.stringify(phrase)})`));
    await run({send, evaluate, click, visible, fill, key, text});
  } finally {
    socket?.close();
    if (browser?.exitCode === null && browser.pid) { const exited = once(browser, 'exit'); browser.kill(); await exited; }
  }
}

test('scheduled-actions editor, home zone and verified writes in Chromium', {timeout:35_000}, async () => {
  const dir = await mkdtemp(join(scratch, 'roost-schedule-web-'));
  const devices = [{id:'eligible', provider:'kasa', simulated:false, kind:'plug', name:'Porch outlet', on:false},
    {id:'simulation', provider:'kasa', simulated:true, kind:'plug', name:'Simulation', on:false},
    {id:'thermostat', provider:'mysa', simulated:false, kind:'thermostat', name:'Thermostat', on:false}];
  const writes = [], detailReads = [];
  let memberLocationReads = 0;
  let home = null, schedule = null, role = 'owner', failReadback = true, localDay = '2030-06-10';
  const server = createServer(async (req, res) => {
    const json = (status, data, headers = {}) => res.writeHead(status, {'Content-Type':'application/json', ...headers}).end(JSON.stringify(data));
    const assets = {'/':'html', '/accounts.css':'css', '/accounts.js':'js'};
    const ext = assets[req.url];
    if (ext) return res.writeHead(200, {'Content-Type':`text/${ext === 'js' ? 'javascript' : ext}`, 'Content-Security-Policy':csp})
      .end(await readFile(new URL(`accounts.${ext}`, web)));
    const path = req.url.replace('/api/v1/', '');
    if (path === 'auth/setup') return json(200, {needs_setup:false});
    if (path === 'auth/sign-in') return json(200, {}, {'X-Roost-Session':'fixture-session'});
    if (req.headers.authorization !== 'Bearer fixture-session') return json(401, {error:'Sign in required'});
    if (path === 'auth/session') return json(200, {role, username:'fixture-owner'});
    if (path === 'auth/sign-out') { role = 'member'; return res.writeHead(204).end(); }
    if (path === 'devices') return json(200, devices);
    if (path === 'settings/schedule-location') {
      if (role !== 'owner') { memberLocationReads++; return json(403, {error:'Owner only'}); }
      if (req.method === 'PUT') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        home = JSON.parse(Buffer.concat(chunks));
        writes.push([req.method, path, home]);
      }
      return json(200, {location:home, day:home ? localDay : null,
        events:{sunset:home?.name ? localDay === '2030-06-10' ? '2030-06-11T03:30:00.000Z' : '2030-06-12T03:31:00.000Z' : null, sunrise:null}});
    }
    if (['schedules','schedules/fixture-schedule'].includes(path)) {
      if (req.method === 'GET' && path === 'schedules') {
        return json(200, schedule ? [schedule] : [], home ? {'X-Roost-Schedule-Time-Zone':home.time_zone} : {});
      }
      if (req.method === 'GET') {
        detailReads.push(path);
        if (failReadback) { failReadback = false; return json(503, {error:'Lost readback'}); }
        return json(200, schedule);
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const payload = JSON.parse(Buffer.concat(chunks));
      writes.push([req.method, path, payload]);
      schedule = {id:'fixture-schedule', ...payload,
        next:payload.enabled ? {at:'2030-06-11T03:30:00.000Z',kind:'sunset',on:true} : null,
        last:req.method === 'PUT' ? {at:'2030-06-10T13:15:00.000Z',kind:'time',on:false,outcome:payload.enabled ? 'confirmed' : 'unconfirmed'} : null};
      return json(req.method === 'POST' ? 201 : 200, schedule);
    }
    if (['scenes','automations'].includes(path)) return json(200, []);
    return json(404, {error:'Fixture route not found'});
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await drive(join(dir, 'browser'), async ({send, evaluate, visible, click, fill, key, text}) => {
      await send('Emulation.setDeviceMetricsOverride', {width:360, height:700, deviceScaleFactor:1, mobile:true});
      await send('Page.navigate', {url:`http://127.0.0.1:${server.address().port}`});
      const signIn = async () => {
        await visible('#auth-form');
        await fill('#auth-form [name=username]', 'fixture-owner');
        await fill('#auth-form [name=password]', 'fixture-only-disposable');
        await click('#access-submit');
      };
      await signIn();
      await click('[data-page=automations]');
      await click('[data-new-automation][aria-disabled=false]');
      await text('Turn a device on or off at set times or solar events.');
      await click('[data-choose-schedule]:enabled');
      await visible('#schedule-form');
      assert.deepEqual(await evaluate('[...document.querySelector("#schedule-device").options].map(x => x.value)'), ['', 'eligible']);
      const trigger = '[data-schedule-trigger]';
      await click(trigger);
      await visible('.schedule-picker:popover-open');
      assert.equal(await evaluate(`(() => {
        const menu = document.querySelector('.schedule-picker:popover-open').getBoundingClientRect();
        const button = document.querySelector('${trigger}').getBoundingClientRect();
        return menu.left >= 8 && menu.right <= innerWidth - 8 && (Math.abs(menu.top - button.bottom - 4) < 1 || Math.abs(button.top - menu.bottom - 4) < 1);
      })()`), true, 'popover remains anchored under production CSP');
      assert.deepEqual(await evaluate('[...document.querySelectorAll(".schedule-picker:popover-open summary")].map(x => x.textContent.trim())'), ['Time', 'Sun Events']);
      assert.equal(await evaluate('document.querySelectorAll(".schedule-picker:popover-open details[open]").length'), 0);
      await click('.schedule-picker:popover-open details:first-child summary');
      await fill('input[aria-label="Scheduled time"]', '06:15');
      await click('.schedule-picker:popover-open [data-apply-schedule-time]');
      assert.match(await evaluate('document.activeElement.textContent'), /Time · 6:15 AM/);
      await click(trigger);
      await visible('.schedule-picker:popover-open');
      await key('Escape', 27);
      await until('Escape restored trigger focus', () => evaluate('!document.querySelector(".schedule-picker:popover-open") && document.activeElement.matches("[data-schedule-trigger]")'));
      assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
      await fill('#schedule-name', 'Evening Porch');
      await fill('#schedule-device', 'eligible');
      await fill('#schedule-repeat', 'weekends');
      await click('[data-save-schedule]');
      await text('Set your home time zone before saving an automation.');
      await click('[data-open-schedule-location]');
      await visible('[data-save-schedule-location]');
      await fill('#schedule-location-form [name=time_zone]', 'America/Los_Angeles');
      await click('[data-save-schedule-location]');
      await until('Verified home time zone closed the dialog', () => evaluate('!document.querySelector("#schedule-location").open'));
      assert.deepEqual(writes[0], ['PUT','settings/schedule-location',{name:null,latitude:null,longitude:null,time_zone:'America/Los_Angeles'}]);
      assert.equal(await evaluate('document.querySelector("#schedule-name").value'), 'Evening Porch');
      assert.equal(await evaluate('document.querySelector("#schedule-device").value'), 'eligible');
      assert.match(await evaluate('document.querySelector("[data-schedule-trigger]").textContent'), /6:15 AM/);
      await click('[data-open-schedule-location]');
      await visible('[data-save-schedule-location]');
      await click('#schedule-location [name=include_location]');
      await fill('#schedule-location [name=name]', 'Home <West>');
      await fill('#schedule-location [name=latitude]', '47.6');
      await fill('#schedule-location [name=longitude]', '-122.3');
      await click('[data-save-schedule-location]');
      await until('Verified home coordinates closed the dialog', () => evaluate('!document.querySelector("#schedule-location").open'));
      assert.deepEqual(writes[1], ['PUT','settings/schedule-location',{name:'Home <West>',latitude:47.6,longitude:-122.3,time_zone:'America/Los_Angeles'}]);
      await click('[data-add-schedule-trigger]');
      await click('[data-schedule-trigger="0:1"]');
      await click('.schedule-picker:popover-open [data-schedule-sun] summary');
      await text('Home <West> · Mon, Jun 10 · Estimated local times');
      assert.match(await evaluate('document.querySelector(".schedule-picker:popover-open [data-schedule-solar=sunset]").textContent'), /8:30 PM/);
      assert.match(await evaluate('document.querySelector(".schedule-picker:popover-open [data-schedule-solar=sunrise]").textContent'), /No event today/);
      await click('.schedule-picker:popover-open [data-schedule-sun] summary');
      localDay = '2030-06-11';
      await click('.schedule-picker:popover-open [data-schedule-sun] summary');
      await text('Home <West> · Tue, Jun 11 · Estimated local times');
      assert.match(await evaluate('document.querySelector(".schedule-picker:popover-open [data-schedule-solar=sunset]").textContent'), /8:31 PM/);
      await click('.schedule-picker:popover-open [data-schedule-solar=sunset]');
      await click('[data-add-schedule-rule]');
      await fill('[data-schedule-action="1"]', 'false');
      await click('[data-save-schedule]');
      await text('Could not confirm the schedule change.');
      assert.equal(await evaluate('document.querySelector("[data-save-schedule]").disabled'), true);
      assert.deepEqual(writes[2], ['POST','schedules',{name:'Evening Porch',device_id:'eligible',repeat:'weekends',enabled:true,
        rules:[{on:true,triggers:[{kind:'time',time:'06:15'},{kind:'sunset'}]},{on:false,triggers:[{kind:'time',time:'18:00'}]}]}]);
      await click('[data-check-schedule]');
      await text('No runs yet');
      assert.deepEqual(detailReads, ['schedules/fixture-schedule','schedules/fixture-schedule']);
      assert.equal(writes.length, 3, 'Check again read the acknowledged ID without replaying POST');
      assert.match(await evaluate('document.querySelector(".schedule-next dd").textContent'), /Mon, Jun 10.*8:30 PM/);
      await click('[data-toggle-schedule][aria-disabled=false]');
      await text('Unconfirmed off');
      await click('[data-toggle-schedule][aria-disabled=false]');
      await text('Last confirmed result');
      await click('[data-edit-schedule][aria-disabled=false]');
      await visible('#schedule-form');
      assert.equal(await evaluate('document.querySelector("#schedule-repeat").value'), 'weekends');
      await click('[data-page=settings]');
      await click('[data-open-schedule-location]');
      await visible('[data-save-schedule-location]');
      assert.equal(await evaluate('document.querySelector("#schedule-location-form [name=time_zone]").value'), 'America/Los_Angeles');
      await key('Escape', 27);
      await click('[data-tab=household]');
      await click('#sign-out');
      await signIn();
      await click('[data-page=automations]');
      await text('Evening Porch');
      assert.equal(await evaluate('document.querySelector("[data-edit-schedule],[data-toggle-schedule],[data-new-automation]")'), null);
      assert.match(await evaluate('document.querySelector(".schedule-next dd").textContent'), /Mon, Jun 10.*8:30 PM/);
      assert.equal(memberLocationReads, 0, 'Members use only the zone header, not owner location settings');
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, {recursive:true, force:true, maxRetries:10, retryDelay:100});
  }
});

// A compiled server, disposable SQLite data, real auth, and only a Kasa transport fixture.
// Optional Android: forward Chrome CDP to ROOST_TEST_CDP_PORT and reverse ROOST_TEST_PORT.
const dist = process.env.ROOST_TEST_DIST;
test('scheduled-actions dashboard creates and pauses a schedule on the real listener', {timeout:35_000, skip:!dist}, async () => {
  const {startServer} = await import(pathToFileURL(resolve(dist, 'main.js')));
  const dir = await mkdtemp(join(scratch, 'roost-schedule-listener-web-'));
  const plug = {key:'fixture-outlet', address:'192.168.23.12', name:'Porch outlet', model:'Fixture', kind:'plug', on:false};
  const credentials = {username:'owner', password:'disposable scheduled browser password'};
  const externalPort = Number(process.env.ROOST_TEST_CDP_PORT || 0);
  const port = Number(process.env.ROOST_TEST_PORT || 0);
  if (externalPort) assert.ok(port, 'Set ROOST_TEST_PORT to the Android reverse port');
  let server, commands = 0;
  try {
    server = await startServer({dbPath:join(dir, 'private', 'roost.sqlite'), port, kasaAdapter:{
      async discover() { return [plug]; }, async read() { return plug; },
      async power() { commands++; throw new Error('Unexpected scheduled power command'); },
    }}, {now:() => Date.parse('2030-06-10T14:00:00Z')});
    const call = async (path, status, {method = 'GET', body, token} = {}) => {
      const response = await fetch(`${server.url}/api/v1/${path}`, {method,
        headers:{...(body && {'Content-Type':'application/json'}), ...(token && {Authorization:`Bearer ${token}`})},
        ...(body && {body:JSON.stringify(body)})});
      const text = await response.text();
      assert.equal(response.status, status, `${method} ${path}: ${text}`);
      return {body:text ? JSON.parse(text) : null, token:response.headers.get('X-Roost-Session')};
    };
    const {token} = await call('auth/setup', 201, {method:'POST', body:credentials});
    const {body:scan} = await call('integrations/kasa/discover', 200, {method:'POST', body:{}, token});
    const deviceId = scan.devices[0].id;
    await call('integrations/kasa/import', 201, {method:'POST', body:{scan_id:scan.scan_id, devices:[{id:deviceId,room:'Porch'}]}, token});
    await drive(join(dir, 'browser'), async ({send, evaluate, visible, click, fill, key, text}) => {
      if (!externalPort) await send('Emulation.setDeviceMetricsOverride', {width:1280, height:800, deviceScaleFactor:1, mobile:false});
      await send('Page.navigate', {url:server.url});
      await visible('#auth-form');
      await fill('#auth-form [name=username]', credentials.username);
      await fill('#auth-form [name=password]', credentials.password);
      await click('#access-submit');
      await click('[data-page=automations]');
      await click('[data-new-automation][aria-disabled=false]');
      await click('[data-choose-schedule]:enabled');
      await visible('#schedule-form');
      await fill('#schedule-name', 'Verified schedule');
      await fill('#schedule-device', deviceId);
      await click('[data-open-schedule-location]');
      await visible('[data-save-schedule-location]');
      await fill('#schedule-location-form [name=time_zone]', 'America/Los_Angeles');
      await click('[data-save-schedule-location]');
      await until('Home dialog closed after listener readback', () => evaluate('!document.querySelector("#schedule-location").open'));
      await click('[data-schedule-trigger]');
      await click('.schedule-picker:popover-open details:first-child summary');
      await fill('[data-schedule-time]', '19:15');
      await click('.schedule-picker:popover-open [data-apply-schedule-time]');
      await click('[data-schedule-trigger]');
      await visible('.schedule-picker:popover-open');
      await key('Escape', 27);
      await until('Picker closed on Escape', () => evaluate('!document.querySelector(".schedule-picker:popover-open")'));
      await click('[data-save-schedule]');
      await text('No runs yet');
      assert.match(await evaluate('document.querySelector(".schedule-next dd").textContent'), /7:15 PM/);
      const {body:[row]} = await call('schedules', 200, {token});
      assert.deepEqual(row.rules, [{on:true,triggers:[{kind:'time',time:'19:15'}]}]);
      assert.equal(row.device_id, deviceId);
      await click('[data-toggle-schedule][aria-disabled=false]');
      await text('Resume');
      assert.equal((await call(`schedules/${row.id}`, 200, {token})).body.enabled, false);
      await click('[data-page=settings]');
      await visible('#view .sidehead [data-open]');
      await click('#view .sidehead [data-open-schedule-location]');
      await visible('#schedule-location[open] [data-save-schedule-location]');
      assert.equal(await evaluate('document.querySelector("#schedule-location-form [name=time_zone]").value'), 'America/Los_Angeles');
      await key('Escape', 27);
      await until('Home location returns focus to Settings', () => evaluate('document.activeElement.matches("#view .sidehead [data-open-schedule-location]")'));
    }, externalPort);
    assert.equal(commands, 0);
  } finally {
    await server?.close();
    await rm(dir, {recursive:true,force:true,maxRetries:10,retryDelay:100});
  }
});
