import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { startServer } from './main.js';
import { createZigbeeDiscovery, runZigbeeWindows, testZigbeeConnection, zigbeeSecuritySnapshot, zigbeeWindowsSupport } from './zigbee.js';

// Allow cold PowerShell/C# startup on loaded Windows test runners without
// widening the production worker or serial I/O deadline.
const runWireFixture = (command: string) => runZigbeeWindows(command, undefined, 25_000);

const path = '/api/v1/settings/zigbee/coordinators';
const credentials = {username:'owner', password:'disposable Zigbee fixture password'};

// Independent wire encoder used solely by the fixture, fed synthetic identifiers.
const wire = (control: number, ezsp: number[]) => {
  const raw = [control];
  let lfsr = 0x42;
  for (const byte of ezsp) {
    raw.push(byte ^ lfsr);
    lfsr = (lfsr >>> 1) ^ ((lfsr & 1) * 0xb8);
  }
  let crc = 65535;
  for (const byte of raw) {
    let x = (crc >>> 8) ^ byte;
    x ^= x >>> 4;
    crc = ((crc << 8) ^ (x << 12) ^ (x << 5) ^ x) & 65535;
  }
  return [...raw, crc >>> 8, crc & 255].flatMap(b => [0x7e,0x7d,0x11,0x13,0x18,0x1a].includes(b) ? [0x7d,b ^ 32] : [b]).concat(0x7e);
};

test('only an owner can scan the server for Zigbee coordinators', {timeout:15_000}, async context => {
  const scratch = process.env.ROOST_TEST_TMP ?? resolve('.test-data');
  mkdirSync(scratch, {recursive:true});
  const dir = mkdtempSync(join(scratch, 'roost-zigbee-'));
  const detected = {supported:true, coordinators:[{model:'Nortek HUSBZB-1' as const, port:'COM7'}]};
  let scans = 0, fail = false, release: (() => void) | undefined, entered: (() => void) | undefined;
  const checked: unknown[] = [];
  const networkChecks: unknown[] = [];
  let authorizeGate: (() => void) | undefined;
  let workerGate: (() => void) | undefined;
  let maintenance = false, setupWrites = 0;
  let workerStage: 'worker_timeout' | 'worker_failed' | undefined;
  let savedSecurity = false;
  const instanceId = 'USB\\VID_10C4&PID_8A2A&MI_01\\private-fixture';
  const fixture = {zigbeeDiscovery:async () => {
    scans++;
    if (fail) throw new Error('private USB instance ID should not appear');
    if (entered) await new Promise<void>(resolve => { release = resolve; entered?.(); });
    return {supported:true, coordinators:[{...detected.coordinators[0],instanceId}]};
  }, async zigbeeTest(target: unknown, checkNetwork?: boolean, createNetwork?: boolean, authorize?: () => Promise<void>) {
    checked.push(target);
    if (checkNetwork) networkChecks.push(target);
    if (createNetwork) {
      if (workerGate) await new Promise<void>(release => { authorizeGate = release; workerGate?.(); });
      try { await authorize!(); }
      catch { return {stage:'formation_blocked',elapsed_ms:50} as const; }
      setupWrites++;
    }
    if (workerStage) return {stage:workerStage,elapsed_ms:7000,private_identity:instanceId};
    if (checkNetwork && savedSecurity) return {stage:'network_checked',elapsed_ms:50,ezsp_version:4,network_state:'saved',
      security:zigbeeSecuritySnapshot({state:'verified',distributed:false,link_key_present:true,hashed_link_key:false,
        policy:'verified',decision:255,trust_center_ieee:'private-radio-address',network_key:'private-key'})} as const;
    return {stage:'unexpected_reply',elapsed_ms:2900,bytes_written:5,bytes_read:6,rejected_frames:1,private_identity:instanceId} as const;
  }};
  const server = await startServer({dbPath:join(dir, 'private', 'roost.sqlite'), port:0, maintenance:() => maintenance, ...fixture});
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
  const createPath = '/api/v1/settings/zigbee/create-network';
  assert.equal((await call(createPath,'POST',member,{confirm:true})).status,403);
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
  savedSecurity = true;
  const snapshot = await call(networkPath,'POST',owner,{test_id:testId});
  assert.equal(snapshot.status,200);
  assert.equal(snapshot.headers.get('cache-control'),'no-store');
  const checkedSecurity = await snapshot.json();
  assert.deepEqual(checkedSecurity.details.security,{
    state:{status:'verified',trust_center:'centralized',link_key_present:true,hashed_link_key:false},
    trust_center_policy:{status:'unrecognized'},
  });
  assert.equal(checkedSecurity.commissioning,false);
  assert.doesNotMatch(JSON.stringify(checkedSecurity),/private-radio-address|private-key/);
  savedSecurity = false;
  fail = true;
  const unavailable = await call(path,'GET',owner);
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), {error:'Could not scan for Zigbee coordinators'});
  assert.equal((await call(testPath,'POST',owner,{test_id:testId})).status,409);
  assert.equal((await call(networkPath,'POST',owner,{test_id:testId})).status,409);
  assert.equal(checked.length,3);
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
  workerStage = undefined;
  const selection = fresh.coordinators[0].test_id;
  assert.equal((await call(createPath,'POST',owner,{test_id:selection})).status,422);
  assert.equal((await call(createPath,'POST',owner,{test_id:selection,confirm:true},'https://other.example')).status,403);
  assert.equal((await call(createPath,'POST',owner,{test_id:selection,confirm:true})).status,200);
  assert.equal((await call(createPath,'POST',owner,{test_id:selection,confirm:true})).status,409);
  assert.equal(setupWrites,1);
  const next = await (await call(path,'GET',owner)).json();
  const workerWaiting = new Promise<void>(resolve => { workerGate = resolve; });
  const pending = call(createPath,'POST',owner,{test_id:next.coordinators[0].test_id,confirm:true});
  await workerWaiting;
  maintenance = true;
  authorizeGate?.();
  assert.equal((await pending).status,503);
  assert.equal(setupWrites,1,'maintenance at the fresh check must block setup writes');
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
  const result = await runWireFixture(zigbeeWindowsSupport + String.raw`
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
  const result = await runWireFixture(zigbeeWindowsSupport + String.raw`
function Check-Version([byte[]] $bytes, [bool] $network = $false, [bool] $failVersionAck = $false) {
  $incoming = [System.IO.MemoryStream]::new($bytes)
  $sent = [System.IO.MemoryStream]::new()
  try {
    $r = [RoostSerialInventory]::InspectVersion($incoming, $sent, 7, $network, $failVersionAck, $null, $false)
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
$denied = @(${wire(0x12,[8,0x80,0x55,0])})
$saved = $denied + @(${wire(0x23,[9,0x80,0x70,0])})
$none = $denied + @(${wire(0x23,[9,0x80,0x70,0x93])})
$unknown = $denied + @(${wire(0x23,[9,0x80,0x70,1])})
$staleNetwork = $denied + @(${wire(0x23,[8,0x80,0x70,0x93])})
$stackCallback = $denied + @(${wire(0x23,[9,0x90,0x19,0x90])})
$savedAfterCallback = @(${wire(0x33,[9,0x80,0x70,0])})
$invalidCommand = $denied + @(${wire(0x23,[9,0x80,0x58,0x30])})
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
  const dashed = (frame: number[]) => '-'+Buffer.from(frame).toString('hex').toUpperCase().match(/../g)!.join('-');
  const verified = {stage:'version_verified',version:4,stack:0x3011,network:null,sent:request+'-81-60-59-7E'};
  const unconfirmed = {stage:'version_unconfirmed',version:null,stack:null,network:null,sent:request};
  const requestedPolicy = verified.sent+dashed(wire(0x11,[8,0,0x55,0,3]));
  const requestedNetwork = requestedPolicy+dashed(wire(0x82,[]))+dashed(wire(0x22,[9,0,0x70,0,0]));
  const completedNetwork = requestedNetwork+dashed(wire(0x83,[]));
  assert.deepEqual(JSON.parse(result),[
    verified,verified,unconfirmed,unconfirmed,unconfirmed,unconfirmed,unconfirmed,
    {stage:'unexpected_reply',version:null,stack:null,network:null,sent:''},
    {...verified,stage:'network_checked',network:'saved',sent:completedNetwork},
    {...verified,stage:'network_checked',network:'none',sent:completedNetwork},
    {...verified,stage:'network_unconfirmed',network:'unknown',sent:completedNetwork},
    {...verified,stage:'network_unconfirmed',sent:completedNetwork},
    {...verified,stage:'network_unconfirmed',sent:requestedPolicy},
    {...verified,stage:'network_unsupported',version:5},
    {...verified,stage:'network_checked',network:'saved',sent:completedNetwork+dashed(wire(0x84,[]))},
    {...verified,stage:'network_rejected',network:'unknown',sent:completedNetwork},
    {...verified,stage:'network_ack'},
  ]);
});

test('Windows Zigbee formation only follows an explicit empty reply and verifies coordinator parameters', {skip:process.platform !== 'win32'}, async () => {
  const boot = [0x1a,0xc1,2,2,0x9b,0x7b,0x7e,...wire(1,[7,0x80,0,4,2,0x11,0x30])];
  const identity = [1,2,3,4,5,6,7,8,0x34,0x12];
  const reply = (index: number, id: number, payload: number[]) => wire(((index & 7) << 4) | ((index+1) & 7),[(7+index)&255,0x80,id,...payload]);
  const replies = [[0x55,0],[0x68,0],[0x1e,0],[0x18,2],[0x22,0]];
  const prefix = [...boot,...reply(1,0x55,[0])];
  const configured = [...prefix,...reply(2,0x53,[0]),...reply(3,0x53,[0])];
  const resumed = (status: number) => [...configured,...reply(4,0x70,[status])];
  const run = (status: number, accepted: number, readback = identity) => [
    ...resumed(status),...replies.slice(0,accepted).flatMap(([id,value],index) => reply(index+5,id,[value])),
    ...(accepted === replies.length ? reply(10,0x28,[0,1,...readback,5,15,0,0,0,0,0,0,0,0]) : []),
  ];
  const replaced = [...resumed(0),...reply(5,0x20,[0]),...reply(6,0x18,[0]),
    ...replies.flatMap(([id,value],index) => reply(index+7,id,[value])),...reply(12,0x28,[0,1,...identity,5,15,0,0,0,0,0,0,0,0])];
  const starting = [...run(0x93,3),...reply(8,0x18,[1]),...reply(9,0x18,[0])];
  const delayed = [...starting,...reply(10,0x18,[2]),...reply(11,0x22,[0]),
    ...reply(12,0x28,[0,1,...identity,5,15,0,0,0,0,0,0,0,0])];
  // A radio that refuses a setting keeps its saved network.
  const refused = [...prefix,...reply(2,0x53,[0x36])];
  const cases = [run(0,0),run(0xbd,0),run(0x93,2),run(0x93,5,[1,2,3,4,5,6,7,9,0x34,0x12]),run(0x93,5),delayed,starting];
  const body = cases.map(bytes => `(Formation @(${bytes.join(',')}))`).concat(`(Formation @(${cases[4].join(',')}) $false)`,`(Formation @(${replaced.join(',')}) $true $true)`,`(Formation @(${replaced.join(',')}) $false $true)`,
    `(Formation @(${refused.join(',')}) $true $true)`).join(',');
  const output = await runWireFixture(zigbeeWindowsSupport + String.raw`
function Formation([byte[]] $bytes, [bool] $allow = $true, [bool] $replace = $false) {
  $incoming = [System.IO.MemoryStream]::new($bytes)
  $sent = [System.IO.MemoryStream]::new()
  try {
    $r = [RoostSerialInventory]::InspectVersion($incoming, $sent, 7, $true, $false, [byte[]]@(${identity.join(',')}), $allow, $replace)
    [pscustomobject]@{ stage = $r.stage; network = $r.network_state; step = $r.formation_step; sent = [Convert]::ToBase64String($sent.ToArray()) }
  } finally { $incoming.Dispose(); $sent.Dispose() }
}
ConvertTo-Json -Compress -InputObject @(${body})
`);
  const rows = JSON.parse(output);
  assert.deepEqual(rows.map((row: {step:string|null}) => row.step),[
    null,null,'form_network','verify_parameters','complete','complete','wait_network_up',null,'complete',null,'configure_stack',
  ]);
  assert.deepEqual(rows.map((row: {stage:string;network:string|null}) => [row.stage,row.network]),[
    ['formation_blocked','saved'],['network_unconfirmed','unknown'],['formation_unconfirmed',null],
    ['formation_unconfirmed',null],['formation_verified','saved'],['formation_verified','saved'],
    ['formation_unconfirmed',null],['formation_blocked',null],
    ['formation_verified','saved'],['formation_blocked','saved'],['formation_unconfirmed',null],
  ]);
  const frameCommands = (encoded: string) => {
    const result: number[][] = [];
    let frame: number[] = [], escape = false;
    for (const byte of Buffer.from(encoded,'base64')) {
      if (byte === 0x7e) {
        if (frame.length >= 6 && frame[0] < 128) {
          let lfsr = 0x42;
          for (let index = 1; index < frame.length-2; index++) {
            frame[index] ^= lfsr;
            lfsr = (lfsr >>> 1) ^ ((lfsr & 1) * 0xb8);
          }
          result.push(frame.slice(3,-2));
        }
        frame = [];
      } else if (escape) { frame.push(byte ^ 32); escape = false; }
      else if (byte === 0x7d) escape = true;
      else frame.push(byte);
    }
    return result;
  };
  const untouched = [[0,4],[0x55,0,3],[0x53,0x0c,2,0],[0x53,0x0d,5,0],[0x70,0,0]];
  assert.deepEqual(frameCommands(rows[0].sent),untouched);
  assert.deepEqual(frameCommands(rows[1].sent),untouched);
  assert.deepEqual(frameCommands(rows[7].sent),untouched);
  assert.deepEqual(frameCommands(rows[10].sent),untouched.slice(0,3));
  assert.equal(frameCommands(rows[5].sent).filter(frame => frame[0] === 0x18).length,3);
  const timedOut = frameCommands(rows[6].sent);
  assert.equal(timedOut.filter(frame => frame[0] === 0x1e).length,1);
  assert.equal(timedOut.some(frame => frame[0] === 0x22),false);
  const formed = frameCommands(rows[4].sent);
  assert.deepEqual(formed.map(frame => frame[0]),[0,0x55,0x53,0x53,0x70,0x55,0x68,0x1e,0x18,0x22,0x28]);
  // The public joining key is the trust center key; the network key stays random.
  assert.deepEqual(formed[6].slice(0,19),[0x68,0x04,0x0b,...Buffer.from('ZigBeeAlliance09')]);
  assert.deepEqual(formed[7].slice(13),[0,0,0,0,0,0x80,0,0]);
  assert.deepEqual(formed[9],[0x22,0]);
  assert.deepEqual(frameCommands(rows[8].sent).slice(4,7).map(frame => frame[0]),[0x70,0x20,0x18]);
  assert.equal(frameCommands(rows[9].sent).some(frame => frame[0] === 0x20),false,'an unauthorized replacement keeps the network');
});

test('Windows test transport rejects a missing Zigbee interface before opening its port', {skip:process.platform !== 'win32'}, async () => {
  const result = await testZigbeeConnection({port:'COM7',instanceId:'USB\\VID_10C4&PID_8A2A&MI_01\\ROOST-NOT-PRESENT'});
  assert.equal(result.stage,'check_port');
  assert.equal(result.bytes_written,undefined);
});

test('Windows Zigbee helper rejects an oversized command before launching', {skip:process.platform !== 'win32'}, async () => {
  await assert.rejects(runZigbeeWindows(' '.repeat(65_537)), /command is too long/);
});

test('Windows formation worker receives denial and cannot proceed without current authorization', {skip:process.platform !== 'win32'}, async () => {
  const script = String.raw`
[Console]::WriteLine('ROOST_ZIGBEE_FORMATION_GATE')
[Console]::Out.Flush()
[Console]::ReadLine()
`;
  let checks = 0;
  assert.equal(await runZigbeeWindows(script, undefined, 25_000, async () => { checks++; throw new Error('maintenance'); }), 'deny');
  assert.equal(await runZigbeeWindows(script, undefined, 25_000, async () => { checks++; }), 'proceed');
  assert.equal(checks, 2);
});

test('unsupported hosts do not launch the Windows inventory and inventory failure is not an empty scan', async () => {
  const inventory = async () => { throw new Error('inventory failure'); };
  assert.deepEqual(await createZigbeeDiscovery('linux', inventory)(), {supported:false, coordinators:[]});
  await assert.rejects(createZigbeeDiscovery('win32', inventory)(), /inventory failure/);
  await assert.rejects(createZigbeeDiscovery('win32', async () => null)(), /Invalid Windows USB inventory/);
  assert.deepEqual(await createZigbeeDiscovery('win32', async () => [])(), {supported:true, coordinators:[]});
});
