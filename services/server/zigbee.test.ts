import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { startServer } from './main.js';
import { createZigbeeDiscovery, runZigbeeWindows, testZigbeeConnection, zigbeeWindowsSupport } from './zigbee.js';

const path = '/api/v1/settings/zigbee/coordinators';
const credentials = {username:'owner', password:'disposable Zigbee fixture password'};

test('only an owner can scan the server for Zigbee coordinators', {timeout:15_000}, async context => {
  const scratch = process.env.ROOST_TEST_TMP ?? resolve('.test-data');
  mkdirSync(scratch, {recursive:true});
  const dir = mkdtempSync(join(scratch, 'roost-zigbee-'));
  const detected = {supported:true, coordinators:[{model:'Nortek HUSBZB-1' as const, port:'COM7'}]};
  let scans = 0, fail = false, release: (() => void) | undefined, entered: (() => void) | undefined;
  const checked: unknown[] = [];
  const networkChecks: unknown[] = [];
  let workerStage: 'worker_timeout' | 'worker_failed' | undefined;
  const instanceId = 'USB\\VID_10C4&PID_8A2A&MI_01\\private-fixture';
  const fixture = {zigbeeDiscovery:async () => {
    scans++;
    if (fail) throw new Error('private USB instance ID should not appear');
    if (entered) await new Promise<void>(resolve => { release = resolve; entered?.(); });
    return {supported:true, coordinators:[{...detected.coordinators[0],instanceId}]};
  }, async zigbeeTest(target: unknown, checkNetwork?: boolean) {
    checked.push(target);
    if (checkNetwork) networkChecks.push(target);
    if (workerStage) return {stage:workerStage,elapsed_ms:7000,private_identity:instanceId};
    return {stage:'unexpected_reply',elapsed_ms:2900,bytes_written:5,bytes_read:6,rejected_frames:1,private_identity:instanceId} as const;
  }};
  const server = await startServer({dbPath:join(dir, 'private', 'roost.sqlite'), port:0, ...fixture});
  context.after(async () => {
    release?.();
    try { await server.close(); }
    finally { rmSync(dir, {recursive:true, force:true}); }
  });
  const call = (target: string, method = 'GET', token?: string, body?: unknown, origin?: string) => fetch(server.url + target, {
    method,
    headers:{...(token && {Authorization:`Bearer ${token}`}), ...(origin && {Origin:origin}), ...(body !== undefined && {'Content-Type':'application/json'})},
    body:body === undefined ? undefined : JSON.stringify(body),
  });
  const setup = await call('/api/v1/auth/setup','POST',undefined,credentials);
  assert.equal(setup.status, 201);
  const owner = setup.headers.get('x-roost-session')!;
  assert.equal((await call('/api/v1/accounts','POST',owner,{...credentials, username:'member'})).status, 201);
  const signin = await call('/api/v1/auth/sign-in','POST',undefined,{...credentials, username:'member'});
  assert.equal(signin.status, 200);
  const member = signin.headers.get('x-roost-session')!;
  assert.equal((await call(path)).status, 401);
  assert.equal((await call(path,'GET',member)).status, 403);
  assert.equal((await call(path,'GET',owner,undefined,'https://other.example')).status, 403);
  const post = await call(path,'POST',owner,{});
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET');
  assert.equal((await call(path,'HEAD',owner)).status, 405);
  assert.equal(scans, 0);
  const testPath = '/api/v1/settings/zigbee/test-connection';
  const networkPath = '/api/v1/settings/zigbee/check-network';
  assert.equal((await call(networkPath,'POST',undefined,{})).status,401);
  assert.equal((await call(networkPath,'POST',member,{})).status,403);
  assert.equal((await call(networkPath,'GET',owner)).status,405);
  assert.equal((await call(testPath,'POST',undefined,{})).status,401);
  assert.equal((await call(testPath,'POST',member,{})).status,403);
  assert.equal((await call(testPath,'GET',owner)).status,405);
  assert.equal((await call(testPath,'POST',owner,{test_id:'COM7'})).status,422);
  assert.deepEqual(checked, []);
  let testId = '';
  try {
    const started = new Promise<void>(resolve => { entered = resolve; });
    const first = call(path,'GET',owner);
    await started;
    const second = await call(path,'GET',owner);
    assert.equal(second.status, 429);
    release?.();
    const response = await first;
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const scan = await response.json();
    testId = scan.coordinators[0].test_id;
    assert.match(testId,/^[0-9a-f-]{36}$/);
    assert.deepEqual(scan,{supported:true,coordinators:[{...detected.coordinators[0],test_id:testId}]});
  } finally { release?.(); entered = undefined; }
  assert.equal(scans, 1);
  assert.equal((await call(testPath,'POST',owner,{test_id:testId},'https://other.example')).status,403);
  const testResponse = await call(testPath,'POST',owner,{test_id:testId});
  assert.equal(testResponse.status,200);
  assert.equal(testResponse.headers.get('cache-control'),'no-store');
  assert.deepEqual(await testResponse.json(),{port:'COM7',outcome:'no_response',details:{stage:'unexpected_reply',elapsed_ms:2900,bytes_written:5,bytes_read:6,rejected_frames:1}});
  assert.deepEqual(checked,[{port:'COM7',instanceId}]);
  assert.deepEqual(networkChecks,[]);
  assert.equal((await call(networkPath,'POST',owner,{test_id:testId},'https://other.example')).status,403);
  const network = await call(networkPath,'POST',owner,{test_id:testId});
  assert.equal(network.status,200);
  assert.equal(network.headers.get('cache-control'),'no-store');
  assert.equal((await network.json()).details.network_state,'unknown');
  assert.deepEqual(networkChecks,[{port:'COM7',instanceId}]);
  fail = true;
  const unavailable = await call(path,'GET',owner);
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), {error:'Could not scan for Zigbee coordinators'});
  assert.equal((await call(testPath,'POST',owner,{test_id:testId})).status,409);
  assert.equal((await call(networkPath,'POST',owner,{test_id:testId})).status,409);
  assert.equal(checked.length,2);
  fail = false;
  const fresh = await (await call(path,'GET',owner)).json();
  assert.notEqual(fresh.coordinators[0].test_id,testId);
  for (const stage of ['worker_timeout','worker_failed'] as const) {
    workerStage = stage;
    const failure = await call(testPath,'POST',owner,{test_id:fresh.coordinators[0].test_id});
    assert.equal(failure.status,503);
    assert.equal(failure.headers.get('cache-control'),'no-store');
    assert.deepEqual(await failure.json(),{error:'Could not complete the Zigbee coordinator test',port:'COM7',details:{stage,elapsed_ms:7000}});
  }
});

test('Zigbee detection uses the assigned port of the exact USB interface, not a display label', async () => {
  const hub = (id: string, PortName: string | null, FriendlyName: string | null, Status = 'OK') =>
    ({InstanceId:`USB\\VID_10C4&PID_8A2A&${id}`, PortName, FriendlyName, Status});
  const discover = createZigbeeDiscovery('win32', async () => [
    hub('MI_00\\private-zwave', 'COM6', 'HubZ Z-Wave (COM6)'),
    hub('MI_01\\private-zigbee', 'COM15', 'HubZ (COM6)'),
    hub('MI_01\\private-missing-driver', null, 'HubZ (COM11)'),
    hub('MI_01\\private-other', 'com7', null),
    hub('MI_01\\private-error', 'COM12', 'HubZ (COM12)', 'Error'),
    hub('MI_011\\private-not-match', 'COM19', 'HubZ (COM19)'),
    {InstanceId:'USB\\VID_1111&PID_2222&MI_01\\private-unrelated', PortName:'COM3', FriendlyName:'Zigbee (COM3)', Status:'OK'},
  ]);
  const model = 'Nortek HUSBZB-1';
  assert.deepEqual(await discover(), {supported:true, coordinators:[
    {model,port:'COM7',instanceId:'USB\\VID_10C4&PID_8A2A&MI_01\\PRIVATE-OTHER'},
    {model,port:'COM15',instanceId:'USB\\VID_10C4&PID_8A2A&MI_01\\PRIVATE-ZIGBEE'},
    {model,port:null},{model,port:null},
  ]});
});

test('Windows ASH parser distinguishes valid power-on and software reset acknowledgements from noise', {skip:process.platform !== 'win32'}, async () => {
  const result = await runZigbeeWindows(zigbeeWindowsSupport + String.raw`
function Test-Frame([byte[]] $data) {
  $stream = [System.IO.MemoryStream]::new($data)
  try { [RoostSerialInventory]::InspectReply($stream) }
  finally { $stream.Dispose() }
}
ConvertTo-Json -Compress -InputObject @(
  (Test-Frame @(0x1A,0xC1,0x02,0x0B,0x0A,0x52,0x7E)),
  (Test-Frame @(0xC1,0x02,0x0B,0x0A,0x53,0x7E)),
  (Test-Frame @(0xC1,0x02,0x0B,0x0A,0x52)),
  (Test-Frame @(0x18,0xC1,0x02,0x0B,0x0A,0x52,0x7E)),
  (Test-Frame @(0xC1,0x02,0x02,0x9B,0x7B,0x7E)),
  (Test-Frame @(0x18,0xC1,0x02,0x0B,0x1A,0xC1,0x02,0x0B,0x0A,0x52,0x7E)),
  (Test-Frame @()),
  (Test-Frame @(0xC2,0x02,0x52,0x98,0xDE,0x7E)),
  (Test-Frame ([byte[]]::new(513)))
)
`);
  const reports = JSON.parse(result);
  assert.deepEqual(reports.map((row: {stage:string}) => row.stage),
    ['reset_ack','unexpected_reply','unexpected_reply','unexpected_reply','reset_ack','reset_ack','no_bytes','unexpected_reply','unexpected_reply']);
  assert.deepEqual(reports.map((row: {bytes_read:number}) => row.bytes_read),[7,6,5,7,6,11,0,6,512]);
  assert.equal(reports[1].ash_frame,null,'corrupt CRC never exposes status metadata');
  assert.equal(reports[4].ash_frame,'RSTACK');
  assert.equal(reports[4].ash_version,2);
  assert.equal(reports[4].ash_code,2);
  assert.equal(reports[5].rejected_frames,1);
  assert.equal(reports[6].first_byte_ms,null);
  assert.equal(reports[7].ash_frame,'ERROR');
  assert.equal(reports[7].ash_version,2);
  assert.equal(reports[7].ash_code,null,'an unrecognized status byte must stay private even with a valid CRC');
  assert.equal(reports[8].read_limit,'attempts');
});

test('Windows EZSP probe verifies version and only an explicit EZSP 4 check attempts to resume a saved network', {skip:process.platform !== 'win32'}, async () => {
  const result = await runZigbeeWindows(zigbeeWindowsSupport + String.raw`
function Check-Version([byte[]] $bytes, [bool] $network = $false, [bool] $failVersionAck = $false) {
  $incoming = [System.IO.MemoryStream]::new($bytes)
  $sent = [System.IO.MemoryStream]::new()
  try {
    $r = [RoostSerialInventory]::InspectVersion($incoming, $sent, 7, $network, $failVersionAck)
    [pscustomobject]@{ stage = $r.stage; version = $r.ezsp_version; stack = $r.stack_version; network = $r.network_state; sent = [BitConverter]::ToString($sent.ToArray()) }
  } finally { $incoming.Dispose(); $sent.Dispose() }
}
$boot = @(0x1A,0xC1,0x02,0x02,0x9B,0x7B,0x7E)
$reply = @(0x01,0x45,0xA1,0xA8,0x50,0x28,0x04,0x82,0x79,0x35,0x7E)
$wrongSequence = @(0x01,0x44,0xA1,0xA8,0x50,0x28,0x04,0x82,0xC1,0x54,0x7E)
$badCrc = @(0x01,0x45,0xA1,0xA8,0x50,0x28,0x04,0x82,0x79,0x36,0x7E)
$callbackPending = @(0x01,0x45,0xA5,0xA8,0x50,0x28,0x04,0x82,0x7F,0x94,0x7E)
$truncated = @(0x01,0x45,0xA3,0xA8,0x50,0x28,0x04,0x82,0xF2,0x75,0x7E)
$callback = @(0x01,0x45,0xA9,0xA8,0x50,0x28,0x04,0x82,0x74,0x77,0x7E)
$saved = @(0x12,0x4A,0xA1,0xD8,0x54,0x5B,0xB1,0x7E)
$none = @(0x12,0x4A,0xA1,0xD8,0xC7,0xE8,0x6B,0x7E)
$unknown = @(0x12,0x4A,0xA1,0xD8,0xE9,0x2D,0xC7,0x7E)
$staleNetwork = @(0x12,0x49,0xA1,0xD8,0xC7,0x73,0xB7,0x7E)
$stackCallback = @(0x12,0x4A,0xB1,0xB1,0xC4,0x2A,0xD9,0x7E)
$savedAfterCallback = @(0x22,0x4A,0xA1,0xD8,0x54,0x57,0x5F,0x7E)
$invalidCommand = @(0x12,0x4A,0xA1,0xF0,0x56,0xF4,0xBC,0x7E)
$versionFive = @(0x01,0x45,0xA1,0xA8,0x51,0x28,0x04,0x82,0x0F,0x81,0x7E)
ConvertTo-Json -Compress -InputObject @(
  (Check-Version ($boot + $reply)), (Check-Version ($boot + $callbackPending)), (Check-Version $boot),
  (Check-Version ($boot + $wrongSequence)), (Check-Version ($boot + $badCrc)),
  (Check-Version ($boot + $truncated)), (Check-Version ($boot + $callback)), (Check-Version $reply),
  (Check-Version ($boot + $reply + $saved) $true), (Check-Version ($boot + $reply + $none) $true),
  (Check-Version ($boot + $reply + $unknown) $true), (Check-Version ($boot + $reply + $staleNetwork) $true),
  (Check-Version ($boot + $reply) $true), (Check-Version ($boot + $versionFive) $true),
  (Check-Version ($boot + $reply + $stackCallback + $savedAfterCallback) $true),
  (Check-Version ($boot + $reply + $invalidCommand) $true), (Check-Version ($boot + $reply + $saved) $true $true)
)
`);
  const request = '00-45-21-A8-50-BC-01-7E';
  const verified = {stage:'version_verified',version:4,stack:0x3011,network:null,sent:request+'-81-60-59-7E'};
  const unconfirmed = {stage:'version_unconfirmed',version:null,stack:null,network:null,sent:request};
  const requestedNetwork = verified.sent+'-7D-31-4A-21-D8-54-2A-CC-6E-7E';
  const completedNetwork = requestedNetwork+'-82-50-3A-7E';
  assert.deepEqual(JSON.parse(result),[
    verified,verified,unconfirmed,unconfirmed,unconfirmed,unconfirmed,unconfirmed,
    {stage:'unexpected_reply',version:null,stack:null,network:null,sent:''},
    {...verified,stage:'network_checked',network:'saved',sent:completedNetwork},
    {...verified,stage:'network_checked',network:'none',sent:completedNetwork},
    {...verified,stage:'network_unconfirmed',network:'unknown',sent:completedNetwork},
    {...verified,stage:'network_unconfirmed',sent:completedNetwork},
    {...verified,stage:'network_unconfirmed',sent:requestedNetwork},
    {...verified,stage:'network_unsupported',version:5},
    {...verified,stage:'network_checked',network:'saved',sent:completedNetwork+'-83-40-1B-7E'},
    {...verified,stage:'network_rejected',network:'unknown',sent:completedNetwork},
    {...verified,stage:'network_ack'},
  ]);
});

test('Windows test transport rejects a missing Zigbee interface before opening its port', {skip:process.platform !== 'win32'}, async () => {
  const result = await testZigbeeConnection({port:'COM7',instanceId:'USB\\VID_10C4&PID_8A2A&MI_01\\ROOST-NOT-PRESENT'});
  assert.equal(result.stage,'check_port');
  assert.equal(result.bytes_written,undefined);
});

test('Windows Zigbee helper rejects an oversized command before launching', {skip:process.platform !== 'win32'}, async () => {
  await assert.rejects(runZigbeeWindows(' '.repeat(32001)), /command is too long/);
});

test('unsupported hosts do not launch the Windows inventory and inventory failure is not an empty scan', async () => {
  const inventory = async () => { throw new Error('inventory failure'); };
  assert.deepEqual(await createZigbeeDiscovery('linux', inventory)(), {supported:false, coordinators:[]});
  await assert.rejects(createZigbeeDiscovery('win32', inventory)(), /inventory failure/);
  await assert.rejects(createZigbeeDiscovery('win32', async () => null)(), /Invalid Windows USB inventory/);
  assert.deepEqual(await createZigbeeDiscovery('win32', async () => [])(), {supported:true, coordinators:[]});
});
