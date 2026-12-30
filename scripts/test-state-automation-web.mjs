// Runs the production dashboard in a disposable Chromium profile against a loopback contract fixture.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const browserPath = process.env.ROOST_TEST_BROWSER || [
  'C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium',
].find(existsSync);
const capabilities = [
  {id:'thermostat', name:'Thermostat', room:'Den', properties:['temperature_c','humidity_percent'], actions:[]},
  {id:'plug', name:'Heater', room:'Den', properties:['on'], actions:['on','off']},
  {id:'light', name:'Lamp', room:'Hall', properties:['on'], actions:['off']},
  {id:'sensor', name:'Outdoor sensor', room:'Yard', properties:['outdoor_temperature_c'], actions:[]},
];
const assets = {'/':['html','html'], '/accounts.css':['css','css'], '/accounts.js':['js','javascript']};
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";
async function until(message, observe) {
  for (let i = 0; i < 100; i++) { const value = await observe(); if (value) return value; await sleep(50); }
  assert.fail(message);
}

async function drive(dir, run, externalPort) {
  assert.ok(browserPath || externalPort, 'Set ROOST_TEST_BROWSER to Chromium');
  let browser, socket;
  try {
    if (!externalPort) browser = spawn(browserPath, ['--headless=new', '--disable-gpu', '--disable-background-networking', '--no-first-run', '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${dir}`, 'about:blank'], {stdio:'ignore'});
    const port = externalPort || await until('Chromium did not start', async () => (await readFile(join(dir, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0]);
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    socket = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl);
    await once(socket, 'open');
    let id = 0;
    const pending = new Map();
    socket.addEventListener('message', ({data}) => { const reply = JSON.parse(data); pending.get(reply.id)?.(reply); pending.delete(reply.id); });
    const send = (method, params) => new Promise(resolve => {
      pending.set(++id, resolve);
      socket.send(JSON.stringify({id, method, params}));
    });
    const evalUI = async expression => {
      const reply = await send('Runtime.evaluate', {expression, returnByValue:true});
      assert.ok(!reply.error && !reply.result.exceptionDetails, JSON.stringify(reply.error || reply.result.exceptionDetails));
      return reply.result.result.value;
    };
    const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
    const visible = selector => until(`Expected visible ${selector}`, () => evalUI(`${query(selector)}?.getClientRects().length`));
    const click = async selector => { await visible(selector); await evalUI(`${query(selector)}.focus(); ${query(selector)}.click()`); };
    const fill = async (selector, value) => {
      await visible(selector);
      await evalUI(`{const field = ${query(selector)}; field.value = ${JSON.stringify(value)}; field.dispatchEvent(new Event('input',{bubbles:true})); field.dispatchEvent(new Event('change',{bubbles:true}));}`);
    };
    const options = selector => evalUI(`[...${query(selector)}.options].map(x => x.value)`);
    const text = phrase => until(`Expected text: ${phrase}`, () => evalUI(`document.body.innerText.includes(${JSON.stringify(phrase)})`));
    const escapeKey = async () => { for (const type of ['keyDown','keyUp']) await send('Input.dispatchKeyEvent', {type, key:'Escape', code:'Escape', windowsVirtualKeyCode:27}); };
    const signIn = async ({username = 'fixture', password = 'fixture-only-disposable'} = {}) => {
      await fill('#auth-form [name=username]', username);
      await fill('#auth-form [name=password]', password);
      await click('#access-submit');
    };
    await run({send, evalUI, query, visible, click, fill, options, text, escapeKey, signIn});
  } finally {
    socket?.close();
    if (browser?.exitCode === null && browser.pid) { const exited = once(browser, 'exit'); browser.kill(); await exited; }
  }
}

const field = (name, index = 0) => `[data-state-rule="${index}"] [name="${name}"]`;

test('Device state editor saves paused, reads back the exact ID, and edits only as owner', {timeout:40_000}, async () => {
  const dir = await mkdtemp(join(process.env.ROOST_TEST_TMP || tmpdir(), 'roost-state-web-'));
  const writes = [];
  let record = null, unknownCreate = null, role = 'owner', wrongRead = false, wrongAck = false, loseAck = false;
  const server = createServer(async (req, res) => {
    const json = (status, data, headers) => res.writeHead(status, {'Content-Type':'application/json', ...headers}).end(JSON.stringify(data));
    if (Object.hasOwn(assets, req.url)) {
      const [ext, type] = assets[req.url];
      return res.writeHead(200, {'Content-Type':`text/${type}`, 'Content-Security-Policy':csp})
        .end(await readFile(new URL(`../services/server/web/accounts.${ext}`, import.meta.url)));
    }
    const path = req.url.replace('/api/v1/', '');
    if (path === 'auth/setup') return json(200, {needs_setup:false});
    if (path === 'auth/sign-in') return json(200, {}, {'X-Roost-Session':'fixture'});
    if (req.headers.authorization !== 'Bearer fixture') return json(401, {error:'Sign in required'});
    if (path === 'auth/session') return json(200, {role, username:'fixture'});
    if (path === 'auth/sign-out') { role = 'member'; return res.writeHead(204).end(); }
    if (['devices','scenes','automations','schedules'].includes(path)) return json(200, []);
    if (path === 'state-automations' && req.method === 'GET') {
      const row = record && wrongRead ? {...record, id:'another-record'} : record;
      wrongRead = false;
      return json(200, {automations:[row, unknownCreate].filter(Boolean), devices:capabilities});
    }
    if (role === 'owner' && ((path === 'state-automations' && req.method === 'POST') ||
      (path === 'state-automations/saved' && req.method === 'PUT'))) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      writes.push([req.method, body]);
      if (req.method === 'PUT' && body.revision !== record.revision) return json(409, {error:'Changed elsewhere'});
      if (req.method === 'POST' && loseAck) {
        loseAck = false;
        unknownCreate = {...body, id:'unconfirmed-create', revision:1, last:null};
        return json(503, {error:'Unknown outcome'});
      }
      record = {...body, id:'saved', revision:(record?.revision ?? 0) + 1, last:null};
      if (req.method === 'POST') wrongRead = true;
      if (loseAck) { loseAck = false; return json(503, {error:'Unknown outcome'}); }
      if (wrongAck) { wrongAck = false; return json(200, {...record, id:'unrelated'}); }
      return json(req.method === 'POST' ? 201 : 200, record);
    }
    return json(404, {error:'Fixture route not found'});
  });
  const exercise = async ({send, evalUI, query, visible, click, fill, options, text, escapeKey, signIn}) => {
    await send('Emulation.setDeviceMetricsOverride', {width:360,height:700,deviceScaleFactor:1,mobile:true});
    await send('Page.navigate', {url:`http://127.0.0.1:${server.address().port}`});
    await signIn();
    await click('[data-page=automations]');
    await click('[data-new-automation][aria-disabled=false]');
    await visible('[data-choose-schedule]:enabled');
    await visible('[data-choose-sync]:enabled');
    await click('[data-choose-state]:enabled');
    await visible('#state-automation-form');
    await fill('#state-name', 'Climate and power');
    assert.deepEqual(await options(field('operator')), ['']);
    assert.equal(await evalUI(`${query(field('operator'))}.disabled && ${query(field('operator'))}.options[0].text === ''`), true);
    assert.equal(await evalUI(`${query(field('value'))} === null`), true);
    await fill(field('source_id'), 'thermostat');
    await fill(field('property'), 'temperature_c');
    assert.deepEqual(await options(field('operator')), ['', 'less_than','goes_below','greater_than','goes_above','equal','not_equal','any_change']);
    await fill(field('operator'), 'less_than');
    await fill(field('value'), '68.18');
    await fill(field('target_id'), 'plug');
    await fill(field('on'), 'on');
    for (const [width,scale,mobile] of [[1128,2,false],[1280,1,false],[1024,1,false],[768,1,false],[360,1,true],[320,1,true]]) {
      await send('Emulation.setDeviceMetricsOverride', {width,height:700,deviceScaleFactor:scale,mobile});
      const layout = await evalUI(`(() => {
        const form = document.querySelector('#state-automation-form');
        const rule = form.querySelector('.state-rule');
        const rect = rule.getBoundingClientRect();
        const controls = [...rule.querySelectorAll('label :is(input,select)')].map(el=>({name:el.name, box:el.getBoundingClientRect()}));
        const overflow = controls.filter(({box})=>box.left<rect.left+2 || box.right>rect.right-2).map(({name})=>name);
        const overlap = controls.flatMap(({name,box},i)=>controls.slice(i+1).filter(({box:b})=>
          Math.min(box.right,b.right)-Math.max(box.left,b.left)>1 && Math.min(box.bottom,b.bottom)-Math.max(box.top,b.top)>1
        ).map(other=>name+'/'+other.name));
        return {form:form.offsetWidth,overflow,overlap,deviceWidths:controls.filter(({name})=>name.endsWith('_id')).map(({box})=>box.width)};
      })()`);
      assert.deepEqual(layout.overflow, [], `${width}px editor overflow: ${JSON.stringify(layout)}`);
      assert.deepEqual(layout.overlap, [], `${width}px controls overlap`);
      assert.ok(layout.deviceWidths.length === 2 && layout.deviceWidths.every(w=>w >= 130), `${width}px device labels are squeezed`);
      if (width >= 1024) assert.ok(layout.form >= 650, `${width}px editor is constrained to ${layout.form}px`);
      if (process.env.ROOST_STATE_LAYOUT_SCREENSHOTS && [1128,360].includes(width)) {
        await send('Runtime.evaluate', {expression:'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))',awaitPromise:true});
        const shot = await send('Page.captureScreenshot');
        assert.ok(shot.result?.data, JSON.stringify(shot.error));
        await writeFile(join(process.env.ROOST_STATE_LAYOUT_SCREENSHOTS, `roost-state-editor-${width}.png`), Buffer.from(shot.result.data,'base64'));
      }
    }
    await send('Emulation.setDeviceMetricsOverride', {width:360,height:700,deviceScaleFactor:1,mobile:true});
    await click('[data-add-state-rule]');
    await fill(field('source_id', 1), 'plug');
    await fill(field('property', 1), 'on');
    assert.deepEqual(await options(field('operator', 1)), ['', 'equal','not_equal','any_change']);
    assert.deepEqual(await options(field('target_id', 1)), ['', 'light']);
    await fill(field('operator', 1), 'any_change');
    await fill(field('target_id', 1), 'light');
    assert.deepEqual(await options(field('on', 1)), ['', 'off']);
    await fill(field('on', 1), 'off');
    const hint = index => evalUI(`document.getElementById(${query(field('operator', index))}.getAttribute('aria-describedby'))?.textContent`);
    assert.match(await hint(0), /every fresh reading below/);
    assert.match(await hint(1), /differs from the previous one/);
    await fill(field('operator'), 'equal');
    assert.match(await hint(0), /compared before rounding/);
    await fill(field('operator'), 'goes_below');
    assert.match(await hint(0), /strictly above/);
    assert.doesNotMatch(await hint(0), /rounding/);
    await fill(field('operator'), 'less_than');
    assert.equal(await evalUI('document.documentElement.scrollWidth <= innerWidth'), true);
    assert.equal(await evalUI('document.body.innerText.includes("Test with sample readings")'), false);
    await click('[data-save-state]');
    await visible('[data-check-state]:not([hidden])');
    const rules = [
      {source_id:'thermostat', property:'temperature_c', operator:'less_than', value:20.1, target_id:'plug', on:true},
      {source_id:'plug', property:'on', operator:'any_change', value:null, target_id:'light', on:false},
    ];
    assert.deepEqual(writes, [['POST', {name:'Climate and power', enabled:false, rules}]]);
    await click('[data-check-state]');
    await visible('[data-toggle-state=saved]');
    assert.equal(writes.length, 1);
    assert.match(await evalUI('document.querySelector("[data-toggle-state=saved]").textContent'), /Resume/);
    await click('[data-edit-state=saved]');
    await visible('#state-automation-form');
    assert.equal(await evalUI(`${query(field('value'))}.value`), '68.18');
    await fill(field('units'), 'C');
    assert.equal(await evalUI(`${query(field('value'))}.value`), '20.1');
    await fill(field('units'), 'F');
    assert.equal(await evalUI(`${query(field('value'))}.value`), '68.18');
    await escapeKey();
    await until('Escape returns to the exact Edit button', () => evalUI('document.activeElement.matches("[data-edit-state=saved]")'));
    assert.equal(writes.length, 1);
    wrongAck = true;
    await click('[data-toggle-state=saved]');
    await visible('[data-check-state]:not([hidden])');
    assert.deepEqual(writes[1], ['PUT', {name:'Climate and power', enabled:true, rules, revision:1}]);
    await click('[data-check-state]');
    await text('Enabled');
    assert.equal(writes.length, 2);
    loseAck = true;
    await click('[data-toggle-state=saved][aria-disabled=false]');
    await visible('[data-check-state]:not([hidden])');
    await click('[data-check-state]');
    await text('Paused');
    assert.equal(writes.length, 3);
    await click('[data-edit-state=saved][aria-disabled=false]');
    await click('[data-add-state-rule]');
    assert.equal(await evalUI(`document.activeElement === ${query(field('source_id', 2))}`), true);
    await click('[data-remove-state-rule="2"]');
    assert.equal(await evalUI(`document.activeElement === ${query(field('source_id', 1))}`), true);
    await fill('#state-name', 'Revised climate and power');
    await fill(field('units'), 'C');
    await fill(field('value'), '-0.12500000000000003');
    await fill(field('units'), 'F');
    for (const [index, entry] of [[2, '-40.18'], [3, '32.0000000000000009'], [4, '3.24e1']]) {
      await click('[data-add-state-rule]');
      await fill(field('source_id', index), 'sensor');
      await fill(field('property', index), 'outdoor_temperature_c');
      await fill(field('operator', index), 'greater_than');
      await fill(field('value', index), entry);
      await fill(field('target_id', index), 'plug');
      await fill(field('on', index), 'off');
    }
    const outdoor = {source_id:'sensor', property:'outdoor_temperature_c', operator:'greater_than', target_id:'plug', on:false};
    const revisedRules = [{...rules[0], value:-0.12500000000000003}, rules[1],
      {...outdoor, value:-40.1}, {...outdoor, value:5e-16}, {...outdoor, value:2 / 9}];
    await click('[data-save-state]');
    await text('Revised climate and power');
    assert.deepEqual(writes[3], ['PUT', {name:'Revised climate and power', enabled:false, revision:3,
      rules:revisedRules}]);
    await click('[data-edit-state=saved][aria-disabled=false]');
    assert.equal(await evalUI(`${query(field('value', 2))}.value`), '-40.18');
    assert.equal(await evalUI(`${query(field('value', 3))}.value`), '32.0000000000000009');
    await fill(field('units', 3), 'C');
    assert.equal(await evalUI(`${query(field('value', 3))}.valueAsNumber`), 5e-16);
    await fill(field('units', 3), 'F');
    assert.equal(await evalUI(`${query(field('value', 3))}.value`), '32.0000000000000009');
    assert.equal(await evalUI(`${query(field('value', 4))}.value`), '32.4');
    await fill(field('operator', 2), 'goes_below');
    await fill(field('value', 2), '-40.18');
    await fill(field('value', 3), '32.0000000000000009');
    await fill('#state-name', 'Revised climate and power again');
    await click('[data-save-state]');
    await text('Revised climate and power again');
    assert.deepEqual(writes[4], ['PUT', {name:'Revised climate and power again', enabled:false, revision:4,
      rules:revisedRules.map((rule, index) => index === 2 ? {...rule, operator:'goes_below'} : rule)}]);
    await click('[data-new-automation][aria-disabled=false]');
    await click('[data-choose-state]:enabled');
    await fill('#state-name', 'Unknown create');
    await fill(field('source_id'), 'plug');
    await fill(field('property'), 'on');
    await fill(field('operator'), 'not_equal');
    await fill(field('value'), 'off');
    await fill(field('target_id'), 'light');
    await fill(field('on'), 'off');
    loseAck = true;
    await click('[data-save-state]');
    await click('[data-check-state]:not([hidden])');
    await text('Could not confirm which automation was created.');
    await visible('[data-save-state]:disabled');
    assert.equal(writes.length, 6);
    await click('[data-dismiss-state]:not([hidden])');
    await visible('[data-edit-state=unconfirmed-create]');
    await click('[data-page=settings]');
    await click('[data-tab=household]');
    await click('#sign-out');
    await signIn();
    await click('[data-page=automations]');
    await text('Revised climate and power again');
    assert.equal(await evalUI('document.querySelector("[data-new-automation], [data-edit-state], [data-toggle-state]") === null'), true);
    assert.equal(writes.length, 6);
  };
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await drive(join(dir, 'browser'), exercise);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, {recursive:true, force:true, maxRetries:10, retryDelay:100});
  }
});

const dist = process.env.ROOST_TEST_DIST;
test('Device state dashboard writes verified revisions through the compiled listener', {timeout:40_000, skip:!dist}, async () => {
  const {startServer} = await import(pathToFileURL(resolve(dist, 'main.js')));
  const dir = await mkdtemp(join(process.env.ROOST_TEST_TMP || tmpdir(), 'roost-state-listener-web-'));
  const plugs = ['Source', 'Target'].map((name, i) => ({key:`fixture-${i}`, name, address:`192.168.23.${i + 12}`, model:'Fixture', kind:'plug', on:false}));
  const credentials = {username:'owner', password:'disposable device state browser password'};
  const externalPort = Number(process.env.ROOST_TEST_CDP_PORT || 0);
  const port = Number(process.env.ROOST_TEST_PORT || 0);
  if (externalPort) assert.ok(port, 'Set ROOST_TEST_PORT to the Android reverse port');
  let server, commands = 0, token;
  try {
    server = await startServer({dbPath:join(dir, 'private', 'roost.sqlite'), port, kasaAdapter:{
      async discover() { return plugs; }, async read(address) { return plugs.find(plug => plug.address === address); },
      async power() { commands++; throw new Error('Unexpected power command'); },
    }});
    const call = async (path, status, method = 'GET', body) => {
      const response = await fetch(`${server.url}/api/v1/${path}`, {method,
        headers:{...(body && {'Content-Type':'application/json'}), ...(token && {Authorization:`Bearer ${token}`})},
        ...(body && {body:JSON.stringify(body)})});
      const content = await response.text();
      assert.equal(response.status, status, `${method} ${path}: ${content}`);
      return {body:content ? JSON.parse(content) : null, token:response.headers.get('X-Roost-Session')};
    };
    ({token} = await call('auth/setup', 201, 'POST', credentials));
    const {body:scan} = await call('integrations/kasa/discover', 200, 'POST', {});
    const [source, target] = ['Source', 'Target'].map(name => scan.devices.find(device => device.name === name).id);
    await call('integrations/kasa/import', 201, 'POST', {scan_id:scan.scan_id, devices:[{id:source,room:'Den'}, {id:target,room:'Hall'}]});
    await drive(join(dir, 'browser'), async ({send, click, fill, text, visible, signIn}) => {
      if (!externalPort) await send('Emulation.setDeviceMetricsOverride', {width:1280,height:800,deviceScaleFactor:1,mobile:false});
      await send('Page.navigate', {url:server.url});
      await signIn(credentials);
      await click('[data-page=automations]');
      await click('[data-new-automation][aria-disabled=false]');
      await click('[data-choose-state]:enabled');
      await fill('#state-name', 'Verified rule');
      await fill(field('source_id'), source);
      await fill(field('property'), 'on');
      await fill(field('operator'), 'equal');
      await fill(field('value'), 'on');
      await fill(field('target_id'), target);
      await fill(field('on'), 'off');
      await click('[data-save-state]');
      await visible('[data-toggle-state][aria-disabled=false]');
      const {body:{automations:[record]}} = await call('state-automations', 200);
      const rules = [{source_id:source, property:'on', operator:'equal', value:true, target_id:target, on:false}];
      assert.deepEqual(record, {id:record.id, revision:1, name:'Verified rule', enabled:false, last:null, rules});
      await click('[data-edit-state][aria-disabled=false]');
      await fill('#state-name', 'Stale tab edit');
      await call(`state-automations/${record.id}`, 200, 'PUT', {revision:1, name:'Other tab', enabled:false, rules});
      await click('[data-save-state]');
      await text('This automation changed elsewhere.');
      await visible('[data-save-state]:disabled');
      await click('.automation-footer [data-back-state]:enabled');
      await text('Other tab');
      await click('[data-toggle-state][aria-disabled=false]');
      await text('Enabled');
      await click('[data-toggle-state][aria-disabled=false]');
      await text('Paused');
      const {body:saved} = await call(`state-automations/${record.id}`, 200);
      assert.deepEqual(saved, {...record, name:'Other tab', revision:4});
    }, externalPort);
    assert.equal(commands, 0);
  } finally {
    await server?.close();
    await rm(dir, {recursive:true, force:true, maxRetries:10, retryDelay:100});
  }
});