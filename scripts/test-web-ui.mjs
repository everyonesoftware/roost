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
import { DatabaseSync } from 'node:sqlite';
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

const climateFacts = (evaluate, section) => evaluate(`Object.fromEntries([...document.querySelectorAll(${JSON.stringify(`${section} dl > div`)})].map(row => [row.querySelector('dt').textContent, row.querySelector('dd').innerText.replace(/\\s+/g, ' ')]))`);
const climateStamp = evaluate => evaluate('document.querySelector(".climate-readings time")?.dateTime ?? ""');

test('Zigbee coordinator scan in Settings shows the host port and handles rescans', {timeout:40_000}, async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'roost-zigbee-ui-'));
  const model = 'Nortek HUSBZB-1';
  const password = 'disposable Zigbee browser password';
  let server, scans = 0, release, releaseTest;
  const tested = [];
  const networksChecked = [];
  const created = [];
  const instanceId = 'USB\\VID_10C4&PID_8A2A&MI_01\\private-ui-fixture';
  try {
    server = await startServer({dbPath:join(scratch, 'private', 'roost.sqlite'), port:0, async zigbeeDiscovery() {
      switch (++scans) {
        case 1:
          await new Promise(resolve => { release = resolve; });
          return {supported:true, coordinators:[{model,port:'COM7',instanceId},{model,port:null}]};
        case 2: throw new Error('private inventory error');
        case 3: return {supported:true, coordinators:[]};
        default: return {supported:false, coordinators:[]};
      }
    }, async zigbeeTest(target, checkNetwork, createNetwork) {
      if (createNetwork) {
        created.push(target);
        return {stage:'formation_verified',elapsed_ms:1400,ezsp_version:4,network_state:'saved'};
      }
      if (checkNetwork) {
        networksChecked.push(target);
        if (networksChecked.length === 2) return {stage:'network_unconfirmed',elapsed_ms:2700,ezsp_version:4,network_bytes_read:0};
        return {stage:'network_checked',elapsed_ms:1300,ezsp_version:4,network_state:networksChecked.length === 1 ? 'saved' : 'none',network_bytes_read:8,
          security:{state:{status:'verified',trust_center:'centralized',link_key_present:true,hashed_link_key:true},
            trust_center_policy:{status:'verified',decision:'reject_unsecured_joins_and_rejoins'}, network_key:'private-fixture-key'}};
      }
      tested.push(target);
      if (tested.length === 1) {
        await new Promise(resolve => { releaseTest = resolve; });
        return {stage:'reset_ack',elapsed_ms:2900,bytes_written:5,bytes_read:6,rejected_frames:0,ash_frame:'RSTACK',ash_version:2,ash_code:2};
      }
      if (tested.length === 3) return {stage:'write_reset',elapsed_ms:350,win32_error:121,bytes_written:2};
      if (tested.length === 4) return {stage:'no_bytes',elapsed_ms:2850,bytes_written:5,bytes_read:0,read_limit:'deadline'};
      if (tested.length === 5) return {stage:'worker_timeout',elapsed_ms:7012};
      return {stage:'version_verified',elapsed_ms:20,bytes_written:5,bytes_read:6,first_byte_ms:12,rejected_frames:0,ash_frame:'RSTACK',ash_version:2,ash_code:11,ezsp_version:4,stack_version:0x3011,version_bytes_read:11};
    }});
    await withBrowser(join(scratch, 'browser'), async ({send, evaluate, until, waitFor, click, key}) => {
      await send('Emulation.setDeviceMetricsOverride', {width:360,height:700,deviceScaleFactor:1,mobile:true});
      await send('Page.navigate', {url:server.url});
      await waitFor('#auth-form');
      await evaluate(`(() => {const form = document.querySelector('#auth-form'); form.elements.username.value='zigbee-owner'; form.elements.password.value=${JSON.stringify(password)}; form.requestSubmit();})()`);
      await click('[data-page=settings]');
      assert.equal(await evaluate('document.querySelector("#zigbee-coordinators").hidden'), true);
      await click('[data-tab=zigbee]');
      await waitFor('#scan-zigbee');
      assert.equal(scans, 0, 'opening Settings does not scan');
      await evaluate('document.querySelector("#scan-zigbee").focus()');
      await key('Enter', 13);
      await until('Zigbee scan pending', async () => scans === 1 && await evaluate('document.querySelector("#scan-zigbee").getAttribute("aria-disabled") === "true"'));
      await key('Enter', 13);
      release();
      await until('COM port and missing driver guidance', () => evaluate('document.querySelector("#zigbee-results").innerText.includes("COM7") && document.querySelector("#zigbee-results").innerText.includes("Device Manager")'));
      assert.equal(scans, 1);
      assert.equal(await evaluate('document.activeElement.id'), 'scan-zigbee');
      assert.equal(await evaluate('document.querySelector("#zigbee-coordinators").getBoundingClientRect().right <= innerWidth'), true);
      const check = '#zigbee-results [data-test-zigbee]';
      await waitFor(check);
      assert.equal(await evaluate(`document.querySelectorAll('${check}').length`), 1);
      assert.equal(tested.length, 0, 'discovery never tests or restarts the radio');
      await evaluate(`document.querySelector('${check}').focus()`);
      await key('Enter', 13);
      await until('Zigbee test pending', async () => tested.length === 1 && await evaluate('document.querySelector("#scan-zigbee").getAttribute("aria-disabled") === "true"'));
      await key('Enter', 13);
      releaseTest();
      await until('Power-on response shows detected, not verified', () => evaluate('document.querySelector("#zigbee-error").textContent.includes("Radio detected") && document.querySelector("#zigbee-error").textContent.includes("not verified")'));
      assert.equal(await evaluate(`document.activeElement.matches('${check}')`), true);
      await click('#zigbee-diagnostics summary');
      assert.match(await evaluate('document.querySelector("#zigbee-report").value'), /Bytes received: 6/);
      assert.match(await evaluate('document.querySelector("#zigbee-report").value'), /RSTACK.*0x02/);
      assert.doesNotMatch(await evaluate('document.querySelector("#zigbee-report").value'), /private-ui-fixture/);
      assert.deepEqual(tested, [{port:'COM7',instanceId}]);
      assert.equal(await evaluate('document.querySelector("#zigbee-report").getBoundingClientRect().right <= innerWidth'), true);
      await evaluate(`document.querySelector('${check}').focus()`);
      await key('Enter', 13);
      await until('Confirmed radio reply', () => evaluate('document.querySelector("#zigbee-status").textContent.includes("Two-way communication verified on COM7")'));
      assert.match(await evaluate('document.querySelector("#zigbee-report").value'), /EZSP protocol version: 4/);
      assert.deepEqual(tested, [{port:'COM7',instanceId},{port:'COM7',instanceId}]);
      await key('Enter', 13);
      await until('Short write surfaced', () => evaluate('document.querySelector("#zigbee-error").textContent.includes("complete reset write")'));
      assert.match(await evaluate('document.querySelector("#zigbee-report").value'), /Windows error: 121\nBytes written: 2 of 5/);
      await key('Enter', 13);
      await until('Silent radio surfaced', () => evaluate('document.querySelector("#zigbee-error").textContent.includes("no serial bytes")'));
      assert.match(await evaluate('document.querySelector("#zigbee-report").value'), /Bytes received: 0\nRead ended at the response deadline/);
      await key('Enter', 13);
      await until('Worker timeout details surfaced from HTTP 503', () => evaluate('document.querySelector("#zigbee-report").value.includes("worker_timeout")'));
      assert.match(await evaluate('document.querySelector("#zigbee-error").textContent'), /No test will be retried automatically/);
      assert.equal(tested.length, 5);
      assert.equal(networksChecked.length, 0, 'scan and connection test must not resume a network');
      const network = '#zigbee-results [data-check-zigbee-network]';
      await evaluate(`document.querySelector('${network}').focus()`);
      await key('Enter', 13);
      await until('Saved network found', () => evaluate('document.querySelector("#zigbee-status").textContent.includes("Saved Zigbee network found on COM7")'));
      const securityReport = await evaluate('document.querySelector("#zigbee-report").value');
      assert.match(securityReport, /Security state: centralized.*hashed link-key flag set/);
      assert.match(securityReport, /Trust Center policy: Reject unsecured joins and rejoins \(not a pairing-window check\)/);
      assert.doesNotMatch(securityReport, /private-fixture-key/);
      assert.equal(await evaluate('document.querySelector("[data-pair-petsafe]") === null'), true);
      assert.equal(await evaluate(`document.activeElement.matches('${network}')`), true);
      await key('Enter', 13);
      await until('Missing result does not mean empty', () => evaluate('document.querySelector("#zigbee-error").textContent.includes("couldn’t determine")'));
      assert.equal(await evaluate('document.querySelector("[data-create-zigbee]") === null'), true);
      assert.match(await evaluate('document.querySelector("#zigbee-report").value'), /Saved network: unknown/);
      assert.match(await evaluate('document.querySelector("#zigbee-report").value'), /Check saved network:.*resume request/);
      await key('Enter', 13);
      await until('No saved network reported', () => evaluate('document.querySelector("#zigbee-status").textContent.includes("reported no saved Zigbee network")'));
      assert.doesNotMatch(await evaluate('document.querySelector("#zigbee-report").value'), /Security state:/);
      assert.deepEqual(networksChecked, Array.from({length:3}, () => ({port:'COM7',instanceId})));
      const create = '[data-create-zigbee]';
      await click(create);
      await until('Creation modal open', () => evaluate('document.querySelector("#zigbee-create-dialog").open'));
      assert.equal(await evaluate('document.activeElement.value'), 'cancel');
      await key('Escape', 27);
      await until('Cancellation restored focus', () => evaluate(`document.activeElement.matches('${create}')`));
      assert.deepEqual(created,[]);
      await key('Enter', 13);
      await click('#zigbee-create-dialog button[value=create]');
      await until('Confirmed network creation', () => evaluate('document.querySelector("#zigbee-status").textContent.includes("Network created on COM7. Joining is closed")'));
      assert.deepEqual(created,[{port:'COM7',instanceId}]);
      assert.equal(await evaluate('document.activeElement.id'), 'scan-zigbee');
      await click('#scan-zigbee');
      await until('Zigbee scan failure', () => evaluate('document.querySelector("#zigbee-error").textContent.includes("Could not scan")'));
      assert.equal(await evaluate('document.querySelector("#zigbee-diagnostics").hidden && document.querySelector("#zigbee-report").value === ""'), true);
      assert.equal(await evaluate('document.querySelector("#zigbee-results").innerText'), '');
      await click('#scan-zigbee');
      await until('No coordinator', () => evaluate('document.querySelector("#zigbee-status").textContent.includes("No supported")'));
      await click('#scan-zigbee');
      await until('Unsupported host', () => evaluate('document.querySelector("#zigbee-status").textContent.includes("Windows only")'));
      await click('[data-tab=household]');
      assert.equal(await evaluate('document.querySelector("#zigbee-coordinators").hidden'), true);
      await click('[data-tab=zigbee]');
      assert.equal(await evaluate('document.querySelector("#zigbee-status").textContent'), '');
      assert.equal(scans, 4);
    });
  } finally {
    release?.();
    releaseTest?.();
    await server?.close();
    await rm(scratch, {recursive:true, force:true, maxRetries:10, retryDelay:100});
  }
});

test('PetSafe Settings requires verified commissioning and a fresh manual read', {timeout:40_000}, async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'roost-petsafe-ui-'));
  const password = 'disposable PetSafe browser password';
  const target = {port:'COM7',instanceId:'USB\\VID_10C4&PID_8A2A&MI_01\\private-petsafe-fixture'};
  const network = '0011223344556677', ieee = 'abcdef1234567890';
  const calls = [];
  const radio = [];
  let server, releaseLock, networkState = 'saved', joinsOpened = true, joinsClosed = false, readFails = false;
  try {
    server = await startServer({dbPath:join(scratch, 'private', 'roost.sqlite'), port:0,
      async zigbeeDiscovery() { return {supported:true,coordinators:[{model:'Nortek HUSBZB-1',...target}]}; },
      async zigbeeTest(_target, _check, create, authorize) {
        assert.deepEqual(_target, target);
        await authorize?.();
        if (create) networkState = 'saved';
        return {stage:create ? 'formation_verified' : 'network_checked',elapsed_ms:30,ezsp_version:4,network_state:networkState,network};
      },
      async petSafeTransport(actual, command, authorize) {
        await authorize();
        assert.deepEqual(actual, target);
        assert.equal(command.network, network);
        radio.push(command.kind);
        const report = {network,ieee,endpoint:12,batteryVolts:5.8,lockState:'not_fully_locked'};
        if (command.kind === 'pair') return {stage:joinsClosed ? 'paired' : 'join_not_closed', ...report,joinOpened:joinsOpened,joinClosed:joinsClosed};
        assert.equal(command.ieee, ieee);
        assert.equal(command.endpoint, 12);
        if (command.kind === 'read') return readFails ? {stage:'read_unconfirmed'} : {stage:'read',...report};
        if (command.kind === 'lock') {
          await new Promise(resolve => { releaseLock = resolve; });
          return {stage:'control_unconfirmed',network,ieee,endpoint:12,lockState:'unlocked'};
        }
        return {stage:'controlled',...report,lockState:'unlocked'};
      },
    });
    await withBrowser(join(scratch, 'browser'), async ({send, onEvent, evaluate, until, waitFor, click, key, text}) => {
      onEvent('Network.requestWillBeSent', ({request}) => {
        const path = new URL(request.url).pathname.match(/^\/api\/v1\/settings\/zigbee\/(.+)$/)?.[1];
        if (path && request.method !== 'OPTIONS') calls.push([request.method,path,request.postData === undefined ? undefined : JSON.parse(request.postData)]);
      });
      await send('Network.enable');
      await send('Emulation.setDeviceMetricsOverride', {width:360,height:700,deviceScaleFactor:1,mobile:false});
      await send('Page.navigate', {url:server.url});
      await waitFor('#auth-form');
      await evaluate(`(() => {const form = document.querySelector('#auth-form'); form.elements.username.value='petsafe-owner'; form.elements.password.value=${JSON.stringify(password)}; form.requestSubmit();})()`);
      await click('[data-page=settings]');
      await click('[data-tab=zigbee]');
      await text('No PetSafe door is paired');
      assert.deepEqual(calls, [['GET','petsafe',undefined]]);
      await click('#scan-zigbee');
      const check = '[data-check-zigbee-network]';
      const pair = '[data-pair-petsafe]';
      await waitFor(check);
      assert.equal(await evaluate(`document.querySelector('${pair}')`), null);
      await click(check);
      await text('Saved Zigbee network found on COM7');
      assert.equal(await evaluate(`document.querySelector('${pair}')`), null);
      await click('[data-replace-zigbee]');
      await waitFor('#zigbee-create-dialog[open]');
      assert.match(await evaluate('document.querySelector("#zigbee-create-note").textContent'), /Erase the network saved on COM7/);
      assert.equal(await evaluate('document.activeElement.value'), 'cancel');
      await key('Escape', 27);
      networkState = 'none';
      await click(check);
      await click('[data-create-zigbee]');
      await click('#zigbee-create-dialog button[value=create]');
      await text('Network created on COM7');
      assert.equal(await evaluate(`document.querySelector('${pair}')`), null);
      await click('#scan-zigbee');
      await click(check);
      await click(pair);
      await waitFor('#petsafe-dialog[open]');
      await key('Escape', 27);
      await until('Pair cancellation restored focus', () => evaluate(`document.activeElement.matches('${pair}')`));
      assert.deepEqual(calls.filter(([,path]) => path.startsWith('petsafe/')), []);
      const confirm = '#petsafe-confirm';
      await click(pair);
      await click(confirm);
      await text('Pairing wasn’t confirmed');
      await text('Could not verify that joining closed');
      assert.equal(await evaluate(`document.querySelector('${pair}')`), null);
      joinsClosed = true;
      joinsOpened = false;
      await click('#scan-zigbee');
      await click(check);
      await click(pair);
      await click(confirm);
      await text('Roost could not verify that a pairing window opened');
      await text('No PetSafe door is paired');
      joinsOpened = true;
      await click('#scan-zigbee');
      await click(check);
      await click(pair);
      await click(confirm);
      await text('Pairing confirmed. Joining is closed.');
      await click('[data-tab=household]');
      await click('[data-tab=zigbee]');
      await waitFor('#petsafe-read');
      assert.equal(await evaluate('document.querySelector("#zigbee-results").hidden'), true);
      assert.equal(await evaluate('document.querySelector("#petsafe-lock").disabled'), true);
      await click('#petsafe-read');
      await text('Door report received');
      await text('Not fully locked');
      await text('5.8 V');
      const seen = await evaluate('document.querySelector("#petsafe time").dateTime');
      assert.ok(Number.isFinite(Date.parse(seen)));
      readFails = true;
      await click('#petsafe-read');
      await text('Read wasn’t confirmed');
      assert.equal(await evaluate('document.querySelector("#petsafe time").dateTime'), seen);
      assert.equal(await evaluate('document.querySelector("#petsafe-lock").disabled'), true);
      readFails = false;
      await click('#petsafe-read');
      await waitFor('#petsafe-lock:enabled');
      await click('#petsafe-lock');
      await waitFor('#petsafe-dialog[open]');
      assert.equal(await evaluate(`document.querySelector('${confirm}').disabled`), true);
      assert.equal(await evaluate('document.querySelector("#petsafe-dialog").getBoundingClientRect().right <= innerWidth'), true);
      await key('Escape', 27);
      await until('Lock cancellation restored focus', () => evaluate('document.activeElement.id === "petsafe-lock"'));
      assert.deepEqual(calls.filter(([,path]) => path === 'petsafe/control'), []);
      await click('#petsafe-lock');
      await click('#petsafe-safety');
      await click(confirm);
      await until('Lock transport pending', () => !!releaseLock);
      assert.equal(await evaluate('["read","lock","unlock"].every(action => document.getElementById("petsafe-" + action).disabled)'), true);
      releaseLock();
      await text('Lock wasn’t confirmed');
      await text('The door reported its actual position below');
      await text('Unlocked');
      assert.equal(await evaluate('document.querySelector("#petsafe-unlock").disabled'), true);
      await click('#petsafe-read');
      await waitFor('#petsafe-unlock:enabled');
      await click('#petsafe-unlock');
      await click('#petsafe-safety');
      await click(confirm);
      await text('Unlock confirmed');
      assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
      const selection = calls.filter(([,path]) => path === 'check-network').slice(-3).map(([, ,body]) => body.test_id);
      assert.equal(new Set(selection).size, 3);
      assert.deepEqual(calls.filter(([,path]) => path.startsWith('petsafe/')), [
        ...selection.map(test_id => ['POST','petsafe/pair',{test_id,confirm:true}]),
        ['POST','petsafe/read',{}], ['POST','petsafe/read',{}], ['POST','petsafe/read',{}],
        ['POST','petsafe/control',{action:'lock',confirm:true}], ['POST','petsafe/read',{}],
        ['POST','petsafe/control',{action:'unlock',confirm:true}],
      ]);
      assert.deepEqual(radio, ['pair','pair','pair','read','read','read','lock','read','unlock']);
      await click('[data-tab=household]');
      await click('#member-details summary');
      await evaluate(`(() => { const form = document.querySelector('#member-form'); form.elements.username.value='petsafe-member'; form.elements.password.value=${JSON.stringify(password)}; form.requestSubmit(); })()`);
      await text('petsafe-member · Member');
      await click('#sign-out');
      await waitFor('#auth-form');
      await evaluate(`(() => { const form = document.querySelector('#auth-form'); form.elements.username.value='petsafe-member'; form.elements.password.value=${JSON.stringify(password)}; form.requestSubmit(); })()`);
      await click('[data-page=settings]');
      await click('[data-tab=household]');
      const before = calls.length;
      await evaluate('location.hash = "#/settings/zigbee"');
      await waitFor('[data-tab=integrations][aria-pressed=true]');
      assert.equal(await evaluate('document.querySelector("[data-tab=zigbee]") === null && document.querySelector("#petsafe").hidden'), true);
      assert.equal(calls.length, before, 'member navigation does not request saved PetSafe data');
    });
  } finally {
    releaseLock?.();
    await server?.close();
    await rm(scratch, {recursive:true, force:true, maxRetries:10, retryDelay:100});
  }
});

test('Daikin uses shared LAN discovery and stays read-only after enrollment', {timeout:40_000}, async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'roost-daikin-ui-'));
  const password = 'disposable Daikin browser password';
  const network = {id:'iot', name:'IoT LAN', subnet:'192.168.1.0/24'};
  const endpoint = {address:'192.168.1.40', key:'021234567890', name:'Fixture Daikin'};
  const lamp = {address:'192.168.1.41', key:'lamp', name:'Fixture Kasa', kind:'switch', model:'Fixture plug', on:false};
  const kasaScans = [], daikinScans = [], requests = [];
  let server, online = true, extendedReadings = true;
  try {
    server = await startServer({dbPath:join(scratch, 'private', 'roost.sqlite'), port:0, daikinPollMs:100, daikinAdapter:{
      listNetworks:() => [network],
      async discover(ids) { daikinScans.push(ids ?? []); return [endpoint]; },
      async read(address, expectedKey) {
        assert.equal(address, endpoint.address);
        assert.equal(expectedKey, endpoint.key);
        if (!online) throw new Error('Fixture disconnected');
        return {...endpoint, temperature_c:21.5, outdoor_temperature_c:-2.4, setpoint_c:22, power_on:true, reported_mode:'heat',
          fan_setting:extendedReadings ? 3 : 4, swing_mode:'both', today_runtime_minutes:24,
          ...(extendedReadings && {energy_today_kwh:2.4})};
      },
    }, kasaAdapter:{
      listNetworks:() => [network],
      async discover(address, ids) { assert.equal(address, undefined); kasaScans.push(ids ?? []); return [lamp]; },
      async read() { return lamp; },
    }});
    await withBrowser(join(scratch, 'browser'), async ({send, evaluate, until, waitFor, click, key, onEvent}) => {
      onEvent('Network.requestWillBeSent', ({request}) => {
        if (request.url.startsWith(`${server.url}/api/v1/`)) requests.push([request.method, new URL(request.url).pathname]);
      });
      assert.ifError((await send('Network.enable')).error);
      await send('Page.navigate', {url:server.url});
      await waitFor('#auth-form');
      await evaluate(`(() => { const form = document.querySelector('#auth-form'); form.elements.username.value='daikin-owner'; form.elements.password.value=${JSON.stringify(password)}; form.requestSubmit(); })()`);
      await click('[data-page=devices]');
      await waitFor('[data-open][aria-disabled=false]');
      await click('[data-open]');
      await click('#integration summary');
      assert.equal(await evaluate('!!document.querySelector("[data-source=daikin]")'), true, 'Daikin is offered on the Daikin-enabled listener');
      await click('[data-source=daikin]');
      await click('[data-source=kasa]');
      await click('#integration summary');
      await waitFor('#live-daikin [data-select]:enabled');
      await waitFor('#live-kasa [data-select]:enabled');
      await click('#network summary');
      await click('[data-network=iot]');
      await click('#network summary');
      await waitFor('#live-daikin [data-select]:enabled');
      await waitFor('#live-kasa [data-select]:enabled');
      assert.deepEqual(daikinScans, [[], ['iot']]);
      assert.deepEqual(kasaScans, [[], ['iot']]);
      const details = '#live-daikin summary';
      await waitFor(details);
      await evaluate(`document.querySelector('${details}').focus()`);
      await key('Enter', 13);
      assert.match(await evaluate('document.querySelector("#live-daikin .result").innerText'), /Local IP: 192\.168\.1\.40/);
      assert.equal(await evaluate('!!document.querySelector("#live-daikin input[type=password]")'), false);
      await click('#live-daikin [data-select]');
      await click('#live-kasa [data-select]');
      await click('[data-import]:enabled');

      const row = '[data-device-detail][aria-label="Fixture Daikin"]';
      const reported = (selector = row) => evaluate(`document.querySelector(${JSON.stringify(`${selector} [data-reported]`)})?.textContent ?? ''`);
      const assertReadings = value => assert.match(value, /Room: 71 °F \(22 °C\).*Outdoor: 28 °F \(-2 °C\).*Setpoint: 72 °F \(22 °C\).*Power setting: On.*Mode: heat.*Last reported \S/i);
      await waitFor(row);
      await waitFor('[data-power][aria-label*="Fixture Kasa"]');
      assertReadings(await reported());
      assert.equal(await evaluate(`!!document.querySelector('${row}').closest('.item').querySelector('[data-power], [data-refresh-device]')`), false);
      online = false;
      await until('Daikin preserves values and marks a failed poll stale', async () => (await reported()).includes('stale'));
      const stale = await reported();
      assertReadings(stale);
      await click('[data-page=home]');
      await waitFor(row);
      assert.equal(await reported(), stale);
      await click(row);
      assert.deepEqual(await climateFacts(evaluate, '.climate-readings'), {
        'Room temperature':'71 °F 22 °C', 'Setpoint':'72 °F 22 °C', 'Outdoor temperature':'28 °F -2 °C',
      });
      assert.deepEqual(await climateFacts(evaluate, '.climate-operation'), {
        'Power setting':'On', 'Mode':'Heating', 'Fan setting':'Level 3', 'Swing':'Vertical and horizontal',
        'Runtime today':'24 min', 'Energy today':'2.4 kWh',
      });
      assert.match(await evaluate('document.querySelector(".climate-readings header").innerText'), /stale/i);
      const staleStamp = await climateStamp(evaluate);
      assert.ok(staleStamp);
      assert.ok(stale.endsWith(await evaluate('document.querySelector(".climate-readings time").textContent')), 'The stale detail preserves the list observation time');
      assert.equal(await evaluate('!!document.querySelector("#view [data-power], #view [data-refresh-device], #device-history-title")'), false);
      assert.doesNotMatch(await evaluate('document.querySelector("#view").innerText'), /192\.168\.1\.40/);
      online = true;
      const fresh = await until('Daikin recovers with a new observation timestamp', async () => {
        const value = await climateStamp(evaluate);
        return value && value !== staleStamp && await evaluate('!document.querySelector(".climate-readings header").innerText.includes("Stale")') && value;
      });
      await evaluate('window.daikinTime = document.querySelector(".climate-readings time"); document.querySelector("[data-edit-device]").focus()');
      extendedReadings = false;
      await until('The same Daikin reading node gets a later observation timestamp', async () => {
        const value = await climateStamp(evaluate);
        return value && value !== fresh && (await climateFacts(evaluate, '.climate-operation'))['Fan setting'] === 'Level 4';
      });
      assert.equal((await climateFacts(evaluate, '.climate-operation'))['Energy today'], undefined);
      assert.equal(await evaluate('window.daikinTime === document.querySelector(".climate-readings time") && document.activeElement.hasAttribute("data-edit-device")'), true);

      const id = decodeURIComponent((await evaluate('location.hash')).split('/').at(-1));
      await click('[data-edit-device][aria-disabled=false]');
      await waitFor('#device-room');
      await evaluate('document.querySelector("#device-room").value = "Office"');
      await click('[data-confirm-device]');
      await until('Daikin room edit appears on the detail page', () => evaluate('!document.querySelector("#device-dialog").open && document.querySelector("[data-device-facts]").innerText.includes("Office")'));
      await click('[data-page=devices]');
      await click('[data-manage-device][aria-label="Options for Fixture Daikin"][aria-disabled=false]');
      await click('[data-remove-device]');
      await click('[data-confirm-device]');
      await until('Only the selected Daikin enrollment is removed', () => evaluate(`!document.querySelector('#device-dialog').open && !document.querySelector('${row}') && document.querySelector('#view').innerText.includes('Fixture Kasa')`));
      const devicePath = `/api/v1/devices/${encodeURIComponent(id)}`;
      assert.deepEqual(requests.filter(([, path]) => path === devicePath || path.startsWith(`${devicePath}/`)), [
        ['PUT', `${devicePath}/metadata`], ['GET', `${devicePath}/metadata`], ['DELETE', devicePath],
      ], 'Only metadata writes and readback and local removal; no history, refresh, or command request');
      await click('[data-page=settings]');
      await click('[data-tab=logs]');
      await until('The owner can see both Daikin read transitions', () => evaluate('document.querySelector("#log-results").innerText.includes("Device read failed")'));
      await evaluate(`document.querySelector('#log-search').focus()`);
      await send('Input.insertText', {text:id});
      assert.deepEqual(await evaluate('Array.from(document.querySelectorAll("#log-results li strong"), node => node.textContent)'),
        ['Device read recovered','Device read failed']);
      assert.doesNotMatch(await evaluate('document.querySelector("#log-results").innerText'), /192\.168\.1\.40/);
    });
  } finally {
    await server?.close();
    await rm(scratch, {recursive:true, force:true, maxRetries:10, retryDelay:100});
  }
});

test('the shared Add devices workflow pairs Mysa alongside Kasa and checks an unconfirmed unpair', {timeout:45_000}, async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'roost-mysa-ui-'));
  const password = 'disposable Mysa browser password';
  const endpoint = {address:'192.168.68.69', id:'C2:AA:BB:CC:DD:EE',port:57959,featureFlags:0};
  const candidate = {endpoint, name:'Mysa-7d366c', model:'Mysa-1234', availableToPair:true};
  const kasa = {key:'lamp', address:'192.168.68.88', kind:'switch', name:'Desk lamp', model:'Fixture plug', on:false};
  let server, pairs = 0, removals = 0, reads = 0, temperature = 19.5, online = true, paired = false;
  try {
    server = await startServer({dbPath:join(scratch, 'private', 'roost.sqlite'), port:0, mysaPollMs:50, mysaAdapter:{
      async discover() { return [{...candidate, availableToPair:!paired}]; },
      async verify(pick) { assert.deepEqual(pick.endpoint, endpoint); return {...candidate, availableToPair:!paired}; },
      async pair(target, pin) { assert.deepEqual(target, endpoint); assert.equal(pin, '135-79-246'); assert.equal(paired, false); pairs++; paired = true; return {fixture:'private pairing'}; },
      async read(target, credentials) { assert.deepEqual(target, endpoint); assert.equal(credentials.fixture,'private pairing'); reads++; if (!online || !paired) throw new Error('Fixture disconnected'); return {temperatureC:temperature, humidityPercent:42, setpointC:22, heatingThresholdC:18.4, coolingThresholdC:24.6, currentMode:'heat', targetMode:'off', model:'BB-V1-0', displayUnits:'fahrenheit', firmwareVersion:'3.17.5'}; },
      async unpair(target, credentials) { assert.deepEqual(target, endpoint); assert.equal(credentials.fixture,'private pairing'); assert.equal(paired, true); if (++removals !== 2) throw new Error('Fixture lost removal confirmation'); paired = false; },
    }, kasaAdapter:{async discover(){return [kasa];}, async read(){return kasa;}}});
    await withBrowser(join(scratch, 'browser'), async ({send, evaluate, until, waitFor, click, key}) => {
      await send('Page.navigate', {url:server.url});
      await waitFor('#auth-form');
      await evaluate(`(() => { const form = document.querySelector('#auth-form'); form.elements.username.value='mysa-owner'; form.elements.password.value=${JSON.stringify(password)}; form.requestSubmit(); })()`);
      await waitFor('[data-page=devices]');
      await click('[data-page=devices]');
      await waitFor('[data-open][aria-disabled=false]');
      await click('[data-open]');
      await click('#integration summary');
      await click('[data-source=kasa]');
      await waitFor('[data-source=mysa]');
      await click('[data-source=mysa]');
      await click('#integration summary');
      await waitFor('#live-kasa [data-select]');
      await waitFor('#live-mysa [data-select]');
      const discovery = '#live-mysa .result';
      assert.equal(await evaluate(`document.querySelector('${discovery} strong').textContent`), 'Mysa-7d366c');
      assert.match(await evaluate(`document.querySelector('${discovery}').innerText`), /Mysa-1234/);
      assert.doesNotMatch(await evaluate(`document.querySelector('${discovery}').innerText`), /192\.168\.68\.69/);
      await evaluate(`document.querySelector('${discovery} summary').focus()`);
      await key('Enter', 13);
      assert.match(await evaluate(`document.querySelector('${discovery}').innerText`), /192\.168\.68\.69/);
      assert.equal(pairs,0);
      await click('#live-kasa [data-select]');
      await click('#live-mysa [data-select]');
      await waitFor('#live-mysa input[type=password]:enabled');
      await evaluate(`document.querySelector('#live-mysa [data-mysa-name]').value='Front Room Mysa'`);
      await evaluate(`document.querySelector('#live-mysa input[type=password]').value='135-79-246'`);
      await click('[data-import]');
      await waitFor('[data-manage-device][aria-label="Options for Front Room Mysa"]');
      await until('Mysa appears beside the Kasa device', () => evaluate(`document.querySelector('#view').textContent.includes('Desk lamp')`));
      const mysaRow = '[data-device-detail][aria-label="Front Room Mysa"]';
      const reported = (selector = mysaRow) => evaluate(`document.querySelector(${JSON.stringify(`${selector} [data-reported]`)})?.textContent ?? ''`);
      await until('Mysa reports a confirmed reading', async () => (await reported()).includes('42% humidity'));
      assert.match(await reported(), /67 °F \(20 °C\).*42% humidity.*Last reported \S/);
      online = false;
      await until('Disconnected Mysa reading is marked stale', async () => (await reported()).includes('stale'));
      const staleReading = await reported();
      assert.match(staleReading, /67 °F \(20 °C\).*Last reported \S/);
      await click('[data-page=home]');
      await waitFor(mysaRow);
      assert.equal(await reported(), staleReading);
      await click(mysaRow);
      assert.deepEqual(await climateFacts(evaluate, '.climate-readings'), {
        'Room temperature':'67 °F 20 °C', 'Setpoint':'72 °F 22 °C', 'Humidity':'42%',
      });
      assert.deepEqual(await climateFacts(evaluate, '.climate-operation'), {
        'Current state':'Heating', 'Target mode':'Off', 'Heating threshold':'65 °F (18 °C)', 'Cooling threshold':'76 °F (25 °C)',
      });
      assert.deepEqual(await climateFacts(evaluate, '.climate-technical'), {'Display units':'Fahrenheit', 'Reported model':'BB-V1-0', 'Firmware':'3.17.5'});
      assert.match(await evaluate('document.querySelector(".climate-readings header").innerText'), /stale/i);
      const staleStamp = await climateStamp(evaluate);
      assert.ok(staleStamp);
      await send('Emulation.setDeviceMetricsOverride', {width:1440, height:900, deviceScaleFactor:1, mobile:false});
      assert.equal(await evaluate(`(() => {
        const [room, setpoint, humidity] = [...document.querySelectorAll('.climate-readings dl > div')];
        const readings = document.querySelector('.climate-readings').getBoundingClientRect();
        const details = document.querySelector('.device-facts').getBoundingClientRect();
        const [a, b, c] = [room, setpoint, humidity].map(el => el.getBoundingClientRect());
        const size = el => parseFloat(getComputedStyle(el.querySelector('dd span')).fontSize);
        return a.left < b.left && a.top === b.top && b.left === c.left && c.top > b.top && size(room) > size(setpoint)
          && details.top === readings.top && details.left >= readings.right;
      })()`), true, 'Temperature leads, with secondary metrics stacked beside it and device facts alongside');
      await send('Emulation.setDeviceMetricsOverride', {width:320, height:650, deviceScaleFactor:1, mobile:false});
      assert.equal(await evaluate(`(() => {
        const readings = document.querySelector('.climate-readings').getBoundingClientRect();
        const details = document.querySelector('.device-facts').getBoundingClientRect();
        return details.top > readings.bottom && document.documentElement.scrollWidth <= document.documentElement.clientWidth;
      })()`), true, 'Device details stack below the readings without horizontal overflow');
      await send('Emulation.setDeviceMetricsOverride', {width:1280, height:850, deviceScaleFactor:1, mobile:false});
      online = true;
      await until('An unchanged Mysa reading gets a fresh timestamp without reloading', async () => {
        const value = await climateStamp(evaluate);
        return value && value !== staleStamp && await evaluate('!document.querySelector(".climate-readings header").innerText.includes("Stale")');
      });
      await click('[data-page=devices]');
      await waitFor('[data-manage-device][aria-label="Options for Front Room Mysa"]');
      temperature = 21;
      await until('Rounded temperature updates without browser write', async () => (await reported()).includes('70 °F (21 °C)'));
      assert.equal(pairs, 1);
      await click('[data-manage-device][aria-label="Options for Front Room Mysa"]');
      await click('[data-remove-device]');
      await waitFor('[data-confirm-device]');
      await key('Escape', 27);
      assert.equal(removals, 0);
      await click('[data-manage-device][aria-label="Options for Front Room Mysa"]');
      await click('[data-remove-device]');
      await click('[data-confirm-device]');
      await waitFor('[data-check-mysa]', 'Unconfirmed removal offers Check connection');
      assert.equal(await evaluate('document.querySelector("[data-check-mysa]").textContent'), 'Check connection');
      assert.equal(await evaluate('!!document.querySelector("[data-confirm-device]")'), false);
      const beforeReopen = reads;
      await click('[data-cancel-device]');
      await send('Page.reload');
      await waitFor('#auth-form');
      await evaluate(`(() => { const form = document.querySelector('#auth-form'); form.elements.username.value='mysa-owner'; form.elements.password.value=${JSON.stringify(password)}; form.requestSubmit(); })()`);
      await click('[data-manage-device][aria-label="Options for Front Room Mysa"]');
      await click('[data-remove-device]');
      await waitFor('[data-check-mysa]', 'Reopening after reload restores the unconfirmed removal');
      assert.equal(reads, beforeReopen, 'Reading saved status must not probe the thermostat');
      online = false;
      const beforeChecks = reads;
      await click('[data-check-mysa]');
      await waitFor('[data-forget-mysa]');
      assert.equal(await evaluate('!!document.querySelector("[data-confirm-device]")'), false, 'Offline is not proof that retry is safe');
      await click('[data-forget-mysa]');
      assert.match(await evaluate('document.querySelector("#device-dialog").textContent'), /does not revoke.*access/i);
      assert.equal(await evaluate('document.activeElement.hasAttribute("data-cancel-forget-mysa")'), true);
      await key('Escape', 27);
      assert.match(await evaluate('document.querySelector("#device-dialog").textContent'), /Unpairing not confirmed/);
      assert.equal(removals, 1);
      online = true;
      await click('[data-check-mysa]');
      await waitFor('[data-confirm-device]');
      assert.equal(await evaluate('document.querySelector("[data-confirm-device]").textContent'), 'Retry unpair');
      await send('Emulation.setDeviceMetricsOverride', {width:390, height:640, deviceScaleFactor:1, mobile:false});
      assert.equal(await evaluate(`[...document.querySelectorAll('#device-dialog .dlgfoot button')].every(button => {
        const {left, right} = button.getBoundingClientRect();
        return left >= 0 && right <= innerWidth;
      })`), true, 'Every recovery action fits at phone width');
      assert.equal(removals, 1, 'Authenticated check does not retry the unpair automatically');
      assert.equal(reads, beforeChecks + 2, 'Each explicit connection check reads once');
      await click('[data-confirm-device]');
      await until('Mysa unpaired and Kasa stays', () => evaluate(`!document.querySelector('#view').textContent.includes('Front Room Mysa') && document.querySelector('#view').textContent.includes('Desk lamp')`));
      assert.equal(removals, 2);
      assert.equal(paired, false);

      await click('[data-open][aria-disabled=false]');
      await click('#integration summary');
      await click('[data-source=mysa]');
      await click('#integration summary');
      await click('#live-mysa [data-select]:enabled');
      await waitFor('#live-mysa [data-mysa-code]:enabled');
      assert.equal(await evaluate(`[...document.querySelectorAll('#live-mysa .result input:enabled')].every(input => {
        const {left,right} = input.getBoundingClientRect();
        return left >= 0 && right <= innerWidth;
      })`), true, 'Mysa inputs fit at phone width');
      await evaluate(`document.querySelector('#live-mysa [data-mysa-name]').value='Front Room Mysa'`);
      await evaluate(`document.querySelector('#live-mysa [data-mysa-code]:enabled').value='135-79-246'`);
      await click('[data-import]');
      await click('[data-manage-device][aria-label="Options for Front Room Mysa"]');
      await click('[data-remove-device]');
      await click('[data-confirm-device]');
      await waitFor('[data-check-mysa]');
      const beforeForget = reads;
      await click('[data-forget-mysa]');
      await click('[data-confirm-device]');
      await until('Forgetting removes only the Mysa row', () => evaluate(`!document.querySelector('#view').textContent.includes('Front Room Mysa') && document.querySelector('#view').textContent.includes('Desk lamp')`));
      assert.equal(removals, 3, 'Forgetting must not send another unpair');
      assert.equal(reads, beforeForget, 'Forgetting must not read the thermostat');
      assert.equal(paired, true, 'Forgetting does not revoke the accessory-side pairing');
    });
  } finally {
    await server?.close();
    await rm(scratch, {recursive:true, force:true, maxRetries:10, retryDelay:100});
  }
});

test('ambiguous Mysa pairing keeps confirmed additions and requires a fresh deliberate scan', {timeout:40_000}, async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'roost-mysa-pair-ui-'));
  const password = 'disposable Mysa pairing password';
  const candidate = (last, name) => ({endpoint:{address:`192.168.68.${last}`, id:`C2:AA:BB:CC:DD:${last}`,port:57959,featureFlags:0}, name, availableToPair:true});
  const good = candidate(60, 'Living Room Mysa');
  const uncertain = candidate(61, 'Bedroom Mysa');
  const pending = candidate(62, 'Office Mysa');
  const dbPath = join(scratch, 'private', 'roost.sqlite');
  let server, db, calls = 0, pendingPairs = 0, removals = 0, pendingReads = 0, online = true, bedroomVisible = true;
  try {
    server = await startServer({dbPath, port:0, mysaAdapter:{
      async discover() {
        if (!online) throw new Error('Fixture LAN scan failed');
        return [good, ...(bedroomVisible ? [uncertain] : []), ...(pendingPairs ? [] : [pending])];
      },
      async verify(pick) { return pick; },
      async pair(target, pin) {
        assert.equal(pin, '135-79-246');
        if (target.id === uncertain.endpoint.id && ++calls <= 2) throw new Error('Fixture lost pairing confirmation');
        if (target.id === pending.endpoint.id) pendingPairs++;
        return {fixture:'private pairing'};
      },
      async read(target) { if (target.id === pending.endpoint.id) pendingReads++; return {temperatureC:20, humidityPercent:42}; },
      async unpair(target) { assert.equal(target.id, pending.endpoint.id); removals++; },
    }});
    db = new DatabaseSync(dbPath);
    db.exec(`CREATE TRIGGER fixture_save_failure BEFORE INSERT ON records WHEN NEW.kind='device' AND json_extract(NEW.body, '$.name')='Office Mysa' BEGIN SELECT RAISE(ABORT, 'fixture'); END`);
    await withBrowser(join(scratch, 'browser'), async ({send, evaluate, until, waitFor, click, key}) => {
      await send('Page.navigate', {url:server.url});
      await waitFor('#auth-form');
      await evaluate(`(() => { const form = document.querySelector('#auth-form'); form.elements.username.value='mysa-owner'; form.elements.password.value=${JSON.stringify(password)}; form.requestSubmit(); })()`);
      await click('[data-page=devices]');
      await click('[data-open][aria-disabled=false]');
      await click('#integration summary');
      await click('[data-source=mysa]');
      await click('#integration summary');
      const row = name => `[...document.querySelectorAll('#live-mysa .result')].find(row => row.querySelector('strong').textContent === ${JSON.stringify(name)})`;
      await until('Both Mysa results are listed', () => evaluate(`!!(${row(good.name)}) && !!(${row(uncertain.name)})`));
      await evaluate(`(() => { for (const input of document.querySelectorAll('#live-mysa [data-select]')) input.click();
        for (const input of document.querySelectorAll('#live-mysa [data-mysa-code]:enabled')) input.value = '135-79-246'; })()`);
      await click('[data-import]');
      await waitFor('[data-rescan=mysa][aria-disabled=false]');
      assert.match(await evaluate('document.querySelector("#wizard-error").textContent'), /Added 1 device/);
      assert.equal(await evaluate(`!!(${row(good.name)})`), false, 'Saved thermostat drops out of the open dialog');
      assert.match(await evaluate(`(${row(uncertain.name)})?.textContent ?? ''`), /Pairing not confirmed/);
      assert.match(await evaluate(`(${row(pending.name)})?.textContent ?? ''`), /Paired in HomeKit · Roost save pending/);
      assert.equal(await evaluate(`(${row(uncertain.name)}).querySelector('[data-select]').disabled`), true);
      online = false;
      await evaluate('document.querySelector("[data-rescan=mysa]").focus()');
      await key('Enter', 13);
      await waitFor('[data-rescan=mysa][aria-disabled=false]');
      assert.match(await evaluate('document.querySelector("#live-mysa header").textContent'), /Could not scan/);
      assert.equal(await evaluate(`!!(${row(uncertain.name)})`), false, 'An old attempt is not a scan result when the LAN scan fails');
      assert.equal(await evaluate('document.activeElement.matches("[data-rescan=mysa]")'), true);
      assert.equal(await evaluate('!!document.querySelector("#live-mysa [data-mysa-code]")'), false);
      assert.match(await evaluate(`(${row(pending.name)})?.textContent ?? ''`), /Paired in HomeKit · Roost save pending/);
      await evaluate('document.querySelector("[data-save-mysa]").focus()');
      await key('Enter', 13);
      await until('Failed local save stays actionable', () => evaluate(`document.querySelector('#wizard-error').textContent.includes('still pending') && document.activeElement.matches('[data-save-mysa]')`));
      assert.equal(pendingPairs, 1);
      assert.equal(pendingReads, 0);
      online = true;
      bedroomVisible = false;
      await click('[data-rescan=mysa]');
      await until('Successful scan lists only the pending local save', () => evaluate(`document.querySelector('#live-mysa header').textContent.includes('1 device found')`));
      assert.equal(await evaluate(`!!(${row(good.name)}) || !!(${row(uncertain.name)})`), false);
      assert.match(await evaluate(`(${row(pending.name)})?.textContent ?? ''`), /Roost save pending/);
      bedroomVisible = true;
      await click('[data-rescan=mysa]');
      await until('A fresh pairable scan allows a normal selection', () => evaluate(`!!(${row(uncertain.name)})?.querySelector('[data-select]:enabled')`));
      assert.equal(calls, 1, 'Scanning never replays Pair Setup');
      const pairBedroom = async () => {
        await evaluate(`(${row(uncertain.name)}).querySelector('[data-select]').click()`);
        await waitFor('#live-mysa [data-mysa-code]:enabled');
        await evaluate(`document.querySelector('#live-mysa [data-mysa-code]:enabled').value = '135-79-246'`);
        await click('[data-import]');
      };
      await pairBedroom();
      await waitFor('[data-rescan=mysa][aria-disabled=false]');
      assert.match(await evaluate('document.querySelector("#wizard-error").textContent'), /Pairing not confirmed\. Scan again/);
      assert.equal(await evaluate(`(${row(uncertain.name)}).querySelector('[data-select]').disabled`), true);
      await click('[data-rescan=mysa]');
      await until('Only fresh pairing results allow another attempt', () => evaluate(`!!(${row(uncertain.name)})?.querySelector('[data-select]:enabled')`));
      assert.equal(calls, 2);
      await pairBedroom();
      await until('Bedroom saved without dismissing the pending Office save', () => evaluate(`!(${row(uncertain.name)}) && !!document.querySelector('[data-manage-device][aria-label="Options for Bedroom Mysa"]') && !!document.querySelector('[data-save-mysa]')`));
      assert.equal(calls, 3);
      db.exec('DROP TRIGGER fixture_save_failure');
      await click('[data-save-mysa]');
      await until('Office Mysa saved locally', () => evaluate(`!(${row(pending.name)}) && !!document.querySelector('[data-manage-device][aria-label="Options for Office Mysa"]')`));
      assert.equal(pendingPairs, 1);
      await click('[data-close]');
      await click('[data-open][aria-disabled=false]');
      await click('#integration summary');
      await click('[data-source=mysa]');
      await until('Reopened wizard finds no remaining new thermostats', () => evaluate(`document.querySelector('#live-mysa header')?.textContent.includes('No compatible devices found')`));
      assert.equal(await evaluate(`document.querySelectorAll('#live-mysa .result').length`), 0);
      await click('[data-close]');
      await click('[data-page=settings]');
      await click('[data-tab=logs]');
      await until('Recorded pairing failure appears in Logs', () => evaluate(`document.querySelector('#log-results')?.textContent.includes('stage=pairing outcome=failed')`));
      await evaluate(`document.querySelector('#log-search').focus()`);
      await send('Input.insertText', {text:'LOCAL-SAVE'});
      await until('Search filters the recorded pairing stages', () => evaluate(`document.querySelector('#log-results').textContent.includes('stage=local-save') && !document.querySelector('#log-results').textContent.includes('stage=pairing')`));
      assert.equal(await evaluate('document.activeElement.id'), 'log-search');
      await click('#refresh-logs');
      await waitFor('#refresh-logs:not([aria-disabled=true])');
      assert.equal(await evaluate('document.querySelector("#log-search").value'), 'LOCAL-SAVE');
      await click('[data-page=devices]');
      db.exec(`CREATE TRIGGER fixture_remove_failure BEFORE DELETE ON records WHEN OLD.kind='device' AND json_extract(OLD.body, '$.name')='Office Mysa' BEGIN SELECT RAISE(ABORT, 'fixture'); END`);
      await click('[data-manage-device][aria-label="Options for Office Mysa"]');
      await click('[data-remove-device]');
      await click('[data-confirm-device]');
      const assertCleanup = async () => {
        await waitFor('[data-check-mysa]');
        assert.equal(await evaluate('document.querySelector("[data-check-mysa]").textContent'), 'Retry local cleanup');
        assert.match(await evaluate('document.querySelector("#device-dialog").textContent'), /Unpaired in HomeKit.*cleanup/s);
        assert.equal(await evaluate('!!document.querySelector("[data-forget-mysa], #device-dialog [data-confirm-device]")'), false);
      };
      await assertCleanup();
      const readsBeforeCleanup = pendingReads;
      await click('[data-cancel-device]');
      await click('[data-manage-device][aria-label="Options for Office Mysa"]');
      await click('[data-remove-device]');
      await assertCleanup();
      db.exec('DROP TRIGGER fixture_remove_failure');
      await click('[data-check-mysa]');
      await until('Local cleanup removes only Office Mysa', () => evaluate(`!document.querySelector('#device-dialog').open && !document.querySelector('#view').textContent.includes('Office Mysa') && document.querySelector('#view').textContent.includes('Bedroom Mysa')`));
      assert.equal(removals, 1);
      assert.equal(pendingReads, readsBeforeCleanup);
    });
  } finally {
    db?.close();
    await server?.close();
    await rm(scratch, {recursive:true, force:true, maxRetries:10, retryDelay:100});
  }
});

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

test('device detail shows recorded state and edits metadata back into Rooms', {timeout:30_000}, async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'roost-device-detail-ui-'));
  const password = 'disposable device detail password';
  const outlet = {key:'tree', address:'192.168.23.10', kind:'switch', name:'Front Room Christmas Lights', model:'HS105(US)', on:false};
  let server, writes = 0, reachable = true;
  try {
    server = await startServer({dbPath:join(scratch, 'private', 'roost.sqlite'), port:0, kasaAdapter:{
      async discover() { return [outlet]; },
      async read() { if (!reachable) throw new Error('Fixture device unavailable'); return {...outlet}; },
      async power() { writes++; return {...outlet}; },
    }});
    const request = async (path, status, token, method = 'GET', body) => {
      const result = await fetch(`${server.url}/api/v1/${path}`, {method,
        headers:{...(body && {'Content-Type':'application/json'}), ...(token && {Authorization:`Bearer ${token}`})},
        ...(body && {body:JSON.stringify(body)})});
      assert.equal(result.status, status, path);
      return result;
    };
    const token = (await request('auth/setup', 201, null, 'POST', {username:'detail-owner', password})).headers.get('X-Roost-Session');
    const scan = await (await request('integrations/kasa/discover', 200, token, 'POST', {})).json();
    const {id} = scan.devices[0];
    await request('integrations/kasa/import', 201, token, 'POST', {scan_id:scan.scan_id, devices:[{id, room:'Unassigned'}]});
    outlet.on = true;
    await request(`devices/${id}/refresh`, 200, token, 'POST', {});
    await withBrowser(join(scratch, 'browser'), async ({send, evaluate, until, waitFor, click, key}) => {
      const resize = (width, height) => send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor:1, mobile:false});
      await resize(1280, 800);
      await send('Page.navigate', {url:server.url});
      await waitFor('#auth-form');
      await evaluate(`(() => { const form = document.querySelector('#auth-form'); form.elements.username.value='detail-owner'; form.elements.password.value=${JSON.stringify(password)}; form.requestSubmit(); })()`);
      await waitFor('[data-device-detail][aria-disabled=false]');
      await evaluate(`document.querySelector('[data-device-detail]').focus()`);
      await key('Enter', 13);
      await until('Device detail and confirmed history', () => evaluate(`document.querySelector('#view h1').textContent==='Front Room Christmas Lights' && document.querySelector('[data-device-facts]')?.innerText.includes('TP-Link Kasa') && document.querySelector('[data-device-facts]')?.innerText.includes('HS105(US)') && document.querySelector('[data-history-content]')?.innerText.includes('Turned on')`));
      assert.equal(await evaluate(`document.activeElement.matches('#view h1')`), true);
      assert.equal(await evaluate(`document.querySelector('[data-history-content]').getBoundingClientRect().right < document.querySelector('[data-device-facts]').getBoundingClientRect().left`), true);
      const homeDetail = `#/home/devices/${encodeURIComponent(id)}`;
      const devicesDetail = `#/devices/${encodeURIComponent(id)}`;
      const at = (hash, heading) => until(`Expected ${heading} at ${hash}`, () => evaluate(
        `location.hash === ${JSON.stringify(hash)} && document.querySelector('#view h1')?.textContent === ${JSON.stringify(heading)}`));
      const traverse = async (direction, hash, heading) => {
        await evaluate(`history.${direction}()`);
        await at(hash, heading);
      };
      assert.equal(await evaluate('location.hash'), homeDetail);
      await traverse('back', '', 'Home');
      assert.equal(await evaluate('document.activeElement.hasAttribute("data-device-detail")'), true);
      await traverse('forward', homeDetail, 'Front Room Christmas Lights');
      await click('[data-page=devices]');
      await at('#/devices', 'Devices');
      await click('[data-page=devices]');
      await click('[data-device-detail]');
      await at(devicesDetail, 'Front Room Christmas Lights');
      await click('[data-page=scenes]');
      await at('#/scenes', 'Scenes');
      await click('[data-page=automations]');
      await at('#/automations', 'Automations');
      await click('[data-page=settings]');
      await at('#/settings', 'Settings');
      await click('[data-tab=household]');
      await at('#/settings/household', 'Settings');
      await traverse('back', '#/settings', 'Settings');
      await waitFor('[data-tab=integrations][aria-pressed=true]');
      await traverse('forward', '#/settings/household', 'Settings');
      await waitFor('[data-tab=household][aria-pressed=true]');
      await traverse('back', '#/settings', 'Settings');
      await traverse('back', '#/automations', 'Automations');
      await traverse('back', '#/scenes', 'Scenes');
      await traverse('back', devicesDetail, 'Front Room Christmas Lights');
      await traverse('back', '#/devices', 'Devices');
      await traverse('back', homeDetail, 'Front Room Christmas Lights');
      await send('Page.reload');
      await waitFor('#auth-form');
      assert.equal(await evaluate('location.hash'), homeDetail);
      assert.equal(await evaluate('document.querySelector("#shell").hidden'), true);
      await evaluate(`(() => { const form = document.querySelector('#auth-form'); form.elements.username.value='detail-owner'; form.elements.password.value=${JSON.stringify(password)}; form.requestSubmit(); })()`);
      await at(homeDetail, 'Front Room Christmas Lights');
      assert.equal(writes, 0, 'history navigation did not send a power command');
      await evaluate(`(() => { const select=document.querySelector('#device-history-range'); select.value='7'; select.dispatchEvent(new Event('change',{bubbles:true})); })()`);
      await until('Seven day history finished', () => evaluate(`document.querySelector('#device-history-range')?.value==='7' && document.querySelector('[data-history-content]')?.innerText.includes('Turned on')`));
      await click('[data-edit-device]');
      await waitFor('#device-room');
      await evaluate(`document.querySelector('#device-name').value='Discard this draft'`);
      await key('Escape', 27);
      assert.equal(await evaluate(`document.activeElement.matches('[data-edit-device]')`), true);
      await click('[data-edit-device]');
      await evaluate(`(() => {
        const fetchReal = window.fetch;
        window.fetch = (url, init) => {
          if (!String(url).endsWith('/metadata') || init.method !== 'PUT') return fetchReal(url, init);
          window.fetch = fetchReal;
          return new Promise(resolve => { window.rejectEdit = () => resolve(Response.json({error:'Fixture rejected the edit'}, {status:409})); });
        };
      })()`);
      await click('[data-confirm-device]');
      await until('Device edit request held', () => evaluate('typeof window.rejectEdit === "function"'));
      await traverse('back', '', 'Home');
      await evaluate('window.rejectEdit()');
      await until('Rejected edit closes when its device is no longer open', () => evaluate(`!document.querySelector('#device-dialog').open`));
      assert.equal(await evaluate(`document.querySelector('[data-power]').getAttribute('aria-disabled')`), 'false');
      assert.equal(await evaluate(`document.querySelector('[data-refresh-device]').getAttribute('aria-disabled')`), 'false');
      await traverse('forward', homeDetail, 'Front Room Christmas Lights');
      await click('[data-edit-device]');
      await evaluate(`(() => { const get=id=>document.getElementById(id); get('device-name').value='  Front Room Tree  '; get('device-room').value='Front Room'; get('device-icon').value='tree'; get('device-icon').dispatchEvent(new Event('change',{bubbles:true})); })()`);
      assert.equal(await evaluate(`document.querySelector('[data-device-icon-preview] use').getAttribute('href')`), '#i-tree');
      await evaluate(`(() => {
        const fetchReal = window.fetch.bind(window);
        window.detailWrites = 0;
        let failReadback = true;
        window.fetch = async (url, init) => {
          if (String(url).endsWith('/metadata')) {
            if (init.method === 'PUT') window.detailWrites++;
            if (init.method === 'GET' && failReadback) { failReadback = false; throw new TypeError('Test readback outage'); }
          }
          return fetchReal(url, init);
        };
      })()`);
      await click('[data-confirm-device]');
      await waitFor('[data-check-device]');
      assert.equal(await evaluate(`document.querySelector('#view h1').textContent`), 'Front Room Christmas Lights');
      const saved = await (await request(`devices/${id}/metadata`, 200, token)).json();
      assert.deepEqual([saved.name, saved.room, saved.icon, saved.on], ['Front Room Tree', 'Front Room', 'tree', true]);
      assert.equal(writes, 0, 'editing did not send a power command');
      await traverse('back', '', 'Home');
      await click('[data-check-device]');
      await until('Readback closes the editor and updates Home without replaying the save', () => evaluate(`!document.querySelector('#device-dialog').open && document.querySelector('[data-device-detail]')?.textContent.includes('Front Room Tree')`));
      await traverse('forward', homeDetail, 'Front Room Tree');
      assert.equal(await evaluate('window.detailWrites'), 1);
      await resize(320, 650);
      assert.equal(await evaluate('document.documentElement.scrollWidth <= document.documentElement.clientWidth'), true);
      await click('[data-edit-device]');
      assert.equal(await evaluate(`document.querySelector('#device-dialog').scrollWidth <= document.querySelector('#device-dialog').clientWidth && document.querySelector('[data-confirm-device]').getBoundingClientRect().bottom <= innerHeight`), true);
      await key('Escape', 27);
      await until('Device editor closed', () => evaluate(`!document.querySelector('#device-dialog').open`));
      await click('[data-back-device]');
      await at('', 'Home');
      assert.deepEqual(await evaluate(`[document.querySelector('#view h1').textContent, document.activeElement.closest('.room').querySelector('h3').textContent, document.activeElement.querySelector('use').getAttribute('href')]`), ['Home', 'Front Room', '#i-tree']);
      await click('[data-page=devices]');
      await click('[data-device-detail]');
      await waitFor('[data-back-device]');
      assert.match(await evaluate(`document.querySelector('[data-back-device]').textContent`), /Back to Devices/);
      await click('[data-power]');
      await until('Mismatched readback reports the command failure without losing state', () => evaluate(`document.querySelector('#home-error').textContent.includes('did not report the requested power state') && !document.querySelector('[data-reported]').textContent.includes('Not confirmed') && document.querySelector('[data-power]').getAttribute('aria-pressed')==='true' && document.querySelector('[data-power]').getAttribute('aria-disabled')==='false'`));
      const beforeOutage = await (await request(`devices/${id}/metadata`, 200, token)).json();
      reachable = false;
      await click('[data-refresh-device]');
      await until('Failed device refresh finishes', () => evaluate(`document.querySelector('#home-error').textContent.includes('could not confirm')`));
      const offline = await (await request(`devices/${id}/metadata`, 200, token)).json();
      assert.equal(offline.reachable, false);
      assert.equal(offline.last_seen_at, beforeOutage.last_seen_at);
      await until('Failed refresh is not confirmed', () => evaluate(`document.querySelector('[data-reported]').textContent.includes('Not confirmed') && document.querySelector('[data-power]').getAttribute('aria-disabled')==='true' && document.querySelector('[data-history-content]').innerText.includes('Not confirmed')`));
      assert.equal(writes, 1, 'only the explicit power click sent a command');
      const missing = '#/devices/missing-device';
      await evaluate(`location.hash = ${JSON.stringify(missing)}`);
      await at(missing, 'Device unavailable');
      const historyLength = await evaluate('history.length');
      await click('[data-back-device]');
      await at('#/devices', 'Devices');
      assert.equal(await evaluate('history.length'), historyLength);
      await evaluate(`location.hash = '#/devices/%'`);
      await at('#/devices/%', 'Home');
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
      await settings();
      await text('In use');
      await send('Page.reload');
      await until('Reload restores the signed-in Settings section', () => evaluate(
        `location.hash === '#/settings/access' && window.signInReferrerPolicy === undefined &&
         document.querySelector('[data-tab=access]')?.getAttribute('aria-pressed') === 'true'`));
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

test('owner discovers and imports Kasa devices without retired integration requests', {timeout:40_000}, async () => {
  assert.ok(executable, 'Set ROOST_TEST_BROWSER to a Chromium executable');
  const scratch = await mkdtemp(join(tmpdir(), 'roost-ui-'));
  let added, signedIn = false, role = 'owner', conflict = true, scanCount = 0, claimed = false;
  let releaseScan, releaseImport;
  const scanGate = new Promise(resolve => { releaseScan = resolve; });
  const importGate = new Promise(resolve => { releaseImport = resolve; });
  const writes = [];
  const retiredRequests = [];
  const garden = {...device, id:'garden', name:'Garden lights', kind:'switch'};
  let gardenAdded;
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
      if (/^integrations\/smartthings(?:[/?]|$)/.test(path)) {
        retiredRequests.push([req.method, path]);
        return respond(404, {error:'Retired integration'});
      }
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
      if (path === 'devices' && req.method === 'GET') return respond(200, [added, gardenAdded].filter(Boolean));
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
      const body = await requestBody();
      writes.push([req.method, path, body]);
      if (path === 'integrations/kasa/discover') {
        if (++scanCount === 1) await scanGate;
        return respond(200, {scan_id:`fixture-scan-${scanCount}`, devices:[{id:device.id, name:device.name, kind:device.kind, model:'EP40(US)', added:!!added, group_id:'fixture-group',outlet:1},{id:garden.id,name:garden.name,kind:garden.kind,model:'EP40(US)',added:!!gardenAdded,group_id:'fixture-group',outlet:2}], expires_in_seconds:30});
      }
      if (path === 'integrations/kasa/import') {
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
    assert.deepEqual(await evaluate('[...document.querySelectorAll("[data-source]")].map(input => input.dataset.source)'), ['kasa'], 'Mysa and Daikin require their server capability markers');
    assert.equal(await evaluate('/SmartThings|personal access token/i.test(document.querySelector("#wizard").innerText)'), false);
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
    await click('[data-page=devices]');
    await click('[data-open][aria-disabled=false]');
    await click('#integration summary');
    await click('[data-source=kasa]');
    await waitFor('#live-kasa [data-select=garden]');
    await click('#network summary');
    await click('[data-network=eth]');
    await waitFor('#live-kasa [data-select=garden]');
    await waitFor('#live-kasa [data-select=test-plug]:disabled');
    await click('#live-kasa [data-select=garden]');
    await click('[data-import]');
    await waitFor('[data-power=garden]');
    assert.deepEqual(writes.slice(7), [
      ['POST','integrations/kasa/discover',{}],
      ['POST','integrations/kasa/discover',{network_ids:['eth']}],
      ['POST','integrations/kasa/import',{scan_id:'fixture-scan-5',devices:[{id:garden.id,room:'Unassigned'}]}],
    ]);
    await click('[data-page=settings]');
    await text('2 connected devices');
    await text(expectedVersion);
    assert.equal(await evaluate('/SmartThings|personal access token/i.test(document.querySelector("#view").innerText)'), false);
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
    assert.equal(await evaluate('!!document.querySelector("#view [data-open]")'), false);
    assert.equal(await evaluate('!!document.querySelector("[data-tab=access]")'), false);
    await click('[data-tab=household]');
    await text('Only the owner can add household members.');
    await text(expectedVersion);
    assert.equal(await evaluate(visible('#member-details summary')), 0);
    assert.equal(await evaluate('localStorage.length + sessionStorage.length'), 0);
    assert.deepEqual(retiredRequests, [], 'the dashboard never calls retired SmartThings routes');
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

test('compiled Roost enrolls an explicit Kasa subset and keeps it after restart', {timeout:30_000}, async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'roost-kasa-enrollment-ui-'));
  const password = 'disposable browser Kasa enrollment password';
  const outlets = ['Desk lamp', 'Spare lamp'].map((name, index) => ({key:`lamp-${index}`, address:`192.168.23.${index + 10}`,
    kind:'switch', name, model:'Fixture outlet', on:false}));
  const lookup = (host, key) => {
    const item = outlets.find(item => item.key === key && item.address === host);
    assert.ok(item, `Unexpected fixture device: ${host} ${key}`);
    return item;
  };
  const powerWrites = [];
  let scans = 0, releaseDiscover;
  const discoverGate = new Promise(resolve => { releaseDiscover = resolve; });
  const options = {dbPath:join(scratch, 'private', 'roost.sqlite'), port:0, kasaAdapter:{
    async discover() {
      scans++;
      await discoverGate;
      return outlets.map(item => ({...item}));
    },
    async read(host, key) { return {...lookup(host, key)}; },
    async power(host, key, on) {
      const item = lookup(host, key);
      item.on = on;
      powerWrites.push([key, on]);
      return {...item};
    },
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
      await send('Page.navigate', {url:server.url});
      await signIn();
      await click('[data-page=devices]');
      await click('[data-open][aria-disabled=false]');
      await click('#integration summary');
      await click('[data-source=kasa]');
      await until('Discovery reaches the fixture transport', () => scans === 1);
      await text('Checking the local network…');
      assert.equal(await evaluate('!!document.querySelector("[data-select]")'), false);
      releaseDiscover();
      await text('Spare lamp');
      const selectedId = await evaluate(`[...document.querySelectorAll('#live-kasa .result')].find(row => row.querySelector('strong').textContent === 'Desk lamp').querySelector('[data-select]').dataset.select`);
      await click(`#live-kasa [data-select="${selectedId}"]`);
      await click('[data-import]');
      await waitFor('[data-power]');
      await text('Unassigned');
      await text('Desk lamp');
      assert.equal(await evaluate('document.querySelectorAll("[data-power]").length'), 1);
      await click('[data-power]');
      await waitFor('[data-power][aria-pressed=true]');
      assert.deepEqual(powerWrites, [['lamp-0', true]]);
      outlets[0].on = false;
      await click('[data-refresh-device]');
      await waitFor('[data-power][aria-pressed=false]');
      await server.close();
      server = undefined;
      server = await startServer(options);
      await send('Page.navigate', {url:server.url});
      await signIn();
      await text('Desk lamp');
      await waitFor('[data-power][aria-pressed=false]');
      assert.equal(await evaluate('document.querySelectorAll("[data-power]").length'), 1);
      assert.equal(scans, 1);
      assert.deepEqual(powerWrites, [['lamp-0', true]]);
    });
  } finally {
    releaseDiscover();
    await server?.close();
    await rm(scratch, {recursive:true, force:true, maxRetries:10, retryDelay:100}).catch(error => {
      if (!['EBUSY','EPERM'].includes(error.code)) throw error;
    });
  }
});

test('owner manages offline Kasa devices in Chromium without replaying removal on readback retry', {timeout:35_000}, async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'roost-device-management-ui-'));
  const password = 'disposable Browser device management password';
  const names = ['Abandoned <plug>', 'Hall plug', 'Spare plug'];
  const outlets = names.map((name, index) => ({key:`management-${index}`, address:`192.168.23.${index + 10}`,
    kind:'switch', name, model:'Fixture outlet', on:false}));
  const powerWrites = [];
  let offline = false, scans = 0, server;
  try {
    server = await startServer({port:0, dbPath:join(scratch, 'private', 'roost.sqlite'), kasaAdapter:{
      async discover() { scans++; return outlets.map(item => ({...item})); },
      async read(host, key) {
        const item = outlets.find(item => item.address === host && item.key === key);
        assert.ok(item, `Unexpected fixture device: ${host} ${key}`);
        if (offline) throw new Error('Fixture device offline');
        return {...item};
      },
      async power(...args) { powerWrites.push(args); throw new Error('Management must not send power commands'); },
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
    const scan = await (await api('integrations/kasa/discover', 200, 'POST', {})).json();
    const deviceIds = names.map(name => scan.devices.find(device => device.name === name).id);
    const [target, hall, spare] = deviceIds;
    await api('integrations/kasa/import', 201, 'POST', {scan_id:scan.scan_id, devices:deviceIds.map(id => ({id,room:'Unassigned'}))});
    const rule = await (await api('automations', 201, 'POST', {device_ids:deviceIds, enabled:false, virtual_device_name:'Grouped outlets'})).json();
    const list = path => api(path, 200).then(response => response.json());
    offline = true;
    await api(`devices/${target}/refresh`, 503, 'POST');
    assert.equal((await list('devices')).find(device => device.id === target).reachable, false);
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
      await waitFor(launch(target), 'Owner can manage the enrolled, offline Kasa plug');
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
      assert.match(await evaluate('document.querySelector("#remove-device-description").textContent'), /won’t change its power or remove it from TP-Link Kasa/);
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
      assert.equal(scans, 1, 'Management must not run discovery');
      assert.deepEqual(powerWrites, [], 'Management must not send power commands');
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
      await click('[data-choose-sync]:enabled');
      await text('Sync devices');
      assert.equal(await evaluate('document.activeElement.textContent'), 'Sync devices');
      assert.equal(await evaluate('location.hash'), '#/automations/new');
      await fill('#device-filter', 'unsaved search');
      await evaluate('history.back()');
      await waitFor('[data-new-automation]');
      assert.equal(await evaluate('location.hash'), '#/automations');
      await evaluate('history.forward()');
      await waitFor('#automation-form');
      assert.equal(await evaluate('document.querySelector("#device-filter").value'), '');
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
      assert.equal(await evaluate('location.hash'), '#/automations/edit/new-rule');
      await text('2 selected');
      await fill('#virtual-name', 'Hall controls');
      await click('[data-save-automation]');
      await text('Virtual device: Hall controls');
      assert.equal(await evaluate('location.hash'), '#/automations');
      await click('[data-edit-automation="existing"]');
      await click('[data-page=automations]');
      await click('[data-edit-automation="new-rule"][aria-disabled=false]');
      await evaluate(`(() => {
        const fetchReal = window.fetch;
        window.fetch = (url, init) => {
          if (!String(url).endsWith('/automations/new-rule') || init.method !== 'PUT') return fetchReal(url, init);
          window.fetch = fetchReal;
          return new Promise(resolve => { window.rejectAutomation = () => resolve(Response.json({error:'Fixture rejected the automation'}, {status:409})); });
        };
      })()`);
      await click('[data-save-automation]');
      await until('Automation write request held', () => evaluate('typeof window.rejectAutomation === "function"'));
      await evaluate('history.go(-2)');
      await until('History reached the other automation', () => evaluate(`location.hash === '#/automations/edit/existing' && !document.querySelector('#automation-form')`));
      await evaluate('window.rejectAutomation()');
      await waitFor('#automation-form');
      assert.deepEqual(await evaluate(`[...document.querySelectorAll('[name=devices]:checked')].map(input => input.value).sort()`), ['desk','landing']);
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
      await click('[data-choose-sync]:enabled');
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
    const pending = new Map(), listeners = new Map();
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      pending.get(message.id)?.(message);
      pending.delete(message.id);
      listeners.get(message.method)?.(message.params);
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
    await run({send, until, evaluate, visible, waitFor, click, text, key, onEvent:(method, listener) => listeners.set(method, listener)});
  } finally {
    socket?.close();
    if (browser.exitCode === null && browser.pid) { const exited = once(browser, 'exit'); browser.kill(); await exited; }
  }
}
