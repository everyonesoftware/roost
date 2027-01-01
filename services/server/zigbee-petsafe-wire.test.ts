import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runZigbeeWindows, zigbeeTestReport, zigbeeWindowsSupport } from './zigbee.js';

// Independent ASH/EZSP v4 fixture. Only MemoryStreams reach the worker.
function wire(control: number, ezsp: number[] = []) {
  let lfsr = 0x42;
  const bytes = [control, ...ezsp.map(byte => {
    const masked = byte ^ lfsr;
    lfsr = (lfsr >>> 1) ^ ((lfsr & 1) * 0xb8);
    return masked;
  })];
  let crc = 65535;
  for (const byte of bytes) {
    let x = (crc >>> 8) ^ byte;
    x ^= x >>> 4;
    crc = ((crc << 8) ^ (x << 12) ^ (x << 5) ^ x) & 65535;
  }
  return [...bytes, crc >>> 8, crc & 255].flatMap(b => [0x7e,0x7d,0x11,0x13,0x18,0x1a].includes(b) ? [0x7d,b ^ 32] : [b]).concat(0x7e);
}

const network = '0102030405060708';
const ieee = '1112131415161718';
const bytes = (hex: string) => [...Buffer.from(hex, 'hex')];
const empty: number[] = [];
function exchange() {
  let tx = 0, rx = 0, ezsp = 7, lastCommand = 0;
  const incoming = [0x1a,0xc1,0x02,0x02,0x9b,0x7b,0x7e];
  const outgoing: number[] = [];
  function frame(data: number[], ack = tx) {
    incoming.push(...wire(rx << 4 | ack, data));
    rx = (rx + 1) & 7;
    outgoing.push(...wire(0x80 | rx));
  }
  function command(id: number, request: number[], reply: number[], before?: () => void, flags = 0x80, separateAck = false) {
    lastCommand = ezsp;
    outgoing.push(...wire(tx << 4 | rx, [ezsp,0,id,...request]));
    tx = (tx + 1) & 7;
    before?.();
    frame([ezsp,flags,id,...reply], separateAck ? (tx + 7) & 7 : tx);
    if (separateAck) incoming.push(...wire(0x80 | tx));
    ezsp = (ezsp + 1) & 255;
  }
  function resume(slots = 6, status = 0) {
    command(0x00,[4],[4,2,0x10,0x54]);
    command(0x53,[0x0c,2,0],[0]);
    command(0x53,[0x0d,5,0],[0]);
    command(0x52,[0x11],[0,slots,0]);
    if (slots === 0) {
      command(0x53,[0x11,4,0],[0]);
      command(0x52,[0x11],[0,4,0]);
    }
    command(0x02,[1,4,1,0,0,0,0,3,0,0,1,0,1,1],[0]);
    command(0x55,[0,3],[0]);
    command(0x70,[0,0],[status], () => {
      frame([8,0x90,0x19,0x90], (tx + 7) & 7); // NETWORK_UP before the command reply, without acknowledging it
      incoming.push(...wire(0x80 | tx));
    });
    if (status !== 0) return;
    command(0x18,empty,[2]);
    command(0x28,empty,[0,1,...bytes(network),0x34,0x12,5,15,0,0,0,0,0,0x80,0,0]);
  }
  function close() {
    command(0x22,[0],[0]);
    command(0x55,[0,3],[0]);
    command(0x56,[0],[0,3]);
  }
  function key(value = 'ZigBeeAlliance09') {
    command(0x6a,[1],[0,0,0,1,...Buffer.from(value),...Array(17).fill(0)]);
  }
  function open() {
    command(0x55,[0,1],[0]);
    command(0x22,[60],[0]);
  }
  function joins() { frame([200,0x90,0x24,0x34,0x12,...bytes(ieee),1,0,0,0]); }
  function inspectSaved() {
    command(0x00,[4],[4,2,0x10,0x54]);
    command(0x55,[0,3],[0]);
    command(0x70,[0,0],[0], () => {
      frame([8,0x90,0x70,0x93]); // Callback with the same ID and sequence is not a reply.
      frame([8,0x80,0x70,0x93]); // Stale synchronous reply is not the current result.
    });
    command(0x28,empty,[0,1,...bytes(network),0x34,0x12,5,15,0,0,0,0,0,0x80,0,0]);
  }
  function packet(profile: number, cluster: number, ep: number, body: number[], node = 0x1234, flags = 0x20) {
    frame([(lastCommand + 91) & 255,0x90,0x45,0,profile & 255,profile >> 8,cluster & 255,cluster >> 8,ep,ep ? 1 : 0,
      flags,0,0,0,4,0xff,0xa0,node & 255,node >> 8,0xff,0xff,body.length,...body]);
  }
  function unicast(profile: number, cluster: number, ep: number, tag: number, zcl: number[], flags = 0x0960, before?: () => void) {
    command(0x34,[0,0x34,0x12,profile & 255,profile >> 8,cluster & 255,cluster >> 8,ep ? 1 : 0,ep,
      flags & 255,flags >> 8,0,0,0,tag,zcl.length,...zcl],[0,0x32],before);
  }
  function shortIdentity() {
    command(0x60,bytes(ieee),[0x34,0x12]);
    unicast(0,1,0,0x60,[0x60,0x34,0x12,0,0],0x0140);
    packet(0,0x8001,0,[0x60,0,...bytes(ieee),0x34,0x12],0x1234,0);
  }
  function mapping() { command(0x61,[0x34,0x12],[0,...bytes(ieee)]); }
  function basic() {
    const string = (id: number, value: string) => [id,0,0,0x42,value.length,...Buffer.from(value)];
    unicast(0x104,0,12,0x61,[0x10,0x61,0,4,0,5,0]);
    packet(0x104,0,12,[0x18,0x61,1,...string(4,'PetSafe'),...string(5,'APA11-113808')]);
  }
  const hex = (v: number[]) => Buffer.from(v).toString('hex').toUpperCase();
  return {incoming,outgoing,frame,command,key,open,joins,resume,close,inspectSaved,packet,unicast,shortIdentity,mapping,basic,hex};
}

test('saved-network snapshot separates ASH acknowledgment from EZSP replies and writes no policy', {skip:process.platform !== 'win32'}, async () => {
  const complete = exchange();
  complete.inspectSaved();
  complete.command(0x69,[],[0,0x94,0,...bytes(ieee)],undefined,0x84,true);
  complete.command(0x56,[0],[0,3]);
  const partial = exchange();
  partial.inspectSaved();
  partial.command(0x69,[],[1,0,0,...bytes(ieee)]);
  partial.command(0x56,[0],[0,255]);
  const overflow = exchange();
  overflow.command(0x00,[4],[4,2,0x10,0x54]);
  overflow.command(0x55,[0,3],[0]);
  overflow.command(0x70,[0,0],[0], () => {
    for (let i = 0; i < 33; i++) overflow.frame([i,0x90,0x19,0x90]);
  });
  overflow.outgoing.splice(overflow.outgoing.lastIndexOf(0x7e,overflow.outgoing.length-2)+1); // No ACK for the unused network reply.
  const disconnected = exchange();
  disconnected.command(0x00,[4],[4,2,0x10,0x54]);
  disconnected.command(0x55,[0,3],[0]);
  const answered = disconnected.incoming.length;
  disconnected.command(0x70,[0,0],[0]);
  disconnected.incoming.splice(answered);
  disconnected.incoming.push(...wire(0x80 | 3)); // ACK alone, then EOF: no EZSP resume result.
  disconnected.outgoing.splice(disconnected.outgoing.lastIndexOf(0x7e,disconnected.outgoing.length-2)+1);
  const cases = [complete,partial,overflow,disconnected];
  const rows = JSON.parse(await runZigbeeWindows(zigbeeWindowsSupport + `
function Snapshot([byte[]] $bytes) {
  $incoming = [IO.MemoryStream]::new($bytes)
  $sent = [IO.MemoryStream]::new()
  $r = [RoostSerialInventory]::InspectSecurity($incoming, $sent, 7)
  @{ stage=$r.stage; fault=$r.link_fault; security=$r.security; sent=([BitConverter]::ToString($sent.ToArray()) -replace '-','') }
}
ConvertTo-Json -Depth 5 -Compress -InputObject @(${cases.map(w => `(Snapshot @(${w.incoming.join(',')}))`).join(',')})
`, undefined, 25_000));
  assert.deepEqual(rows.map((row: {sent:string}) => row.sent),cases.map(w => w.hex(w.outgoing)));
  assert.deepEqual(rows.map((row: {stage:string;fault:string|null}) => [row.stage,row.fault]),[
    ['network_checked',null],['network_checked',null],['network_unconfirmed','event_queue_overflow'],['network_unconfirmed','disconnected'],
  ]);
  assert.deepEqual(rows[0].security,{state:'verified',policy:'verified',distributed:false,link_key_present:true,hashed_link_key:true,decision:3});
  assert.deepEqual(rows[1].security,{state:'unavailable',policy:'unrecognized',distributed:null,link_key_present:null,hashed_link_key:null,decision:null});
  assert.equal(rows[2].security,null);
  assert.equal(rows[3].security,null);
});

test('dispatcher retains callbacks across unrelated commands and ACKs a retransmission only once for delivery', {skip:process.platform !== 'win32'}, async () => {
  const state = [8,0x80,0x69,0,0,0,...bytes(ieee)];
  const event = (status: number) => [99,0x90,0x19,status];
  const incoming = [
    ...wire(0x11,event(1)), ...wire(0x19,event(1)), // ASH duplicate, same frame number with reTx set
    ...wire(0x22,state), ...wire(0x32,event(2)), ...wire(0x43,[9,0x80,0x56,0,3]), ...wire(0x53,event(3)),
  ];
  const expected = [
    ...wire(0x11,[8,0,0x69]), ...wire(0x82), ...wire(0x82), ...wire(0x83),
    ...wire(0x23,[9,0,0x56,0]), ...wire(0x84), ...wire(0x85), ...wire(0x86),
  ];
  const result = JSON.parse(await runZigbeeWindows(zigbeeWindowsSupport + `
$incoming = [IO.MemoryStream]::new([byte[]]@(${incoming.join(',')}))
$sent = [IO.MemoryStream]::new()
$events = [RoostSerialInventory]::InspectEvents($incoming, $sent, 7)
ConvertTo-Json -Compress -InputObject @{ events=$events; sent=([BitConverter]::ToString($sent.ToArray()) -replace '-','') }
`, undefined, 25_000));
  assert.deepEqual(result,{events:[1,2,3],sent:Buffer.from(expected).toString('hex').toUpperCase()});
});

async function fixture(w: ReturnType<typeof exchange>, allow: boolean, expectedNetwork = network, kind = 'pair', windowMs = 60_000) {
  const report = await runZigbeeWindows(zigbeeWindowsSupport + `
$incoming = [IO.MemoryStream]::new([byte[]]@(${w.incoming.join(',')}))
$sent = [IO.MemoryStream]::new()
$r = [RoostSerialInventory]::InspectPetSafe($incoming, $sent, 7, '${kind}', '${expectedNetwork}', '${ieee}', 12, $${allow}, ${windowMs})
ConvertTo-Json -Compress -InputObject @{ stage = $r.stage; network = $r.network_identity; joinOpened = $r.joinOpened; joinClosed = $r.joinClosed; ieee = $r.ieee; endpoint = $r.endpoint; batteryVolts = $r.batteryVolts; lockState = $r.lockState; trace = $r.join_trace; sent = ([BitConverter]::ToString($sent.ToArray()) -replace '-','') }
`, undefined, 25_000);
  const parsed = JSON.parse(report);
  assert.equal(parsed.sent, w.hex(w.outgoing));
  return parsed;
}

const nothing = {ieee:null,endpoint:null,batteryVolts:null,lockState:null};

test('PetSafe pairing never opens joining without authorization or with a private joining key', {skip:process.platform !== 'win32'}, async () => {
  for (const [allow,value,stage] of [[false,'ZigBeeAlliance09','authorization_denied'],[true,'some-private-key','network_key_unsupported']] as const) {
    const w = exchange();
    w.resume(); w.close(); w.key(value);
    const {sent,trace,...result} = await fixture(w,allow);
    assert.deepEqual(result,{stage,network,joinOpened:null,joinClosed:true,...nothing});
  }
});

test('PetSafe pairing opens one window, closes it on the join, then verifies the door', {skip:process.platform !== 'win32'}, async () => {
  const w = exchange();
  w.resume(); w.close(); w.key(); w.open(); w.joins(); w.close();
  w.shortIdentity(); w.mapping(); w.basic();
  w.unicast(0x104,1,12,0x62,[0x10,0x62,0,0x20,0]);
  w.packet(0x104,1,12,[0x18,0x62,1,0x20,0,0,0x20,56]);
  w.unicast(0x104,0x101,12,0x63,[0x10,0x63,0,0,0]);
  w.packet(0x104,0x101,12,[0x18,0x63,1,0,0,0,0x30,1]);
  w.mapping();
  const {sent,trace,...result} = await fixture(w,true);
  assert.match(trace,/^channel=15 child_slots=6>6 window=\d+ms fault=none joins=1:0x1 children=0 callbacks=24x1$/);
  assert.deepEqual(result,{stage:'paired',network,joinOpened:true,joinClosed:true,ieee,endpoint:12,batteryVolts:5.6,lockState:'locked'});
});

test('PetSafe pairing closes the window when nothing joins', {skip:process.platform !== 'win32'}, async () => {
  const w = exchange();
  w.resume(); w.close(); w.key(); w.open(); w.close();
  const {sent,trace,...result} = await fixture(w,true,network,'pair',0);
  assert.match(trace,/^channel=15 child_slots=6>6 window=\d+ms fault=none joins=none children=0 callbacks=none$/);
  assert.deepEqual(result,{stage:'no_device',network,joinOpened:true,joinClosed:true,...nothing});
});

test('PetSafe pairing traces a join attempt that it does not accept', {skip:process.platform !== 'win32'}, async () => {
  const w = exchange();
  w.resume(); w.close(); w.key(); w.open();
  // A child join, then a Trust Center rejoin that the policy denies.
  w.command(0x22,[0],[0], () => {
    w.frame([201,0x90,0x23,0,1,0x34,0x12,...bytes(ieee),3]);
    w.frame([202,0x90,0x24,0x34,0x12,...bytes(ieee),3,2,0,0]);
  });
  w.command(0x55,[0,3],[0]); w.command(0x56,[0],[0,3]);
  const {stage,trace} = await fixture(w,true,network,'pair',0);
  assert.equal(stage,'no_device');
  assert.match(trace,/ joins=3:2x1 children=1 callbacks=23x1,24x1$/);
});

test('PetSafe pairing resets the radio when closing the window is not confirmed', {skip:process.platform !== 'win32'}, async () => {
  const w = exchange();
  w.resume(); w.close(); w.key(); w.open();
  w.command(0x22,[0],[0]); w.command(0x55,[0,3],[0]); w.command(0x56,[0],[0,1]);
  w.outgoing.push(0x1a,0xc0,0x38,0xbc,0x7e);
  const {stage,joinClosed} = await fixture(w,true,network,'pair',0);
  assert.equal(stage,'join_not_closed');
  assert.equal(joinClosed,null);
});

test('PetSafe rejects a changed extended PAN before any join or device command', {skip:process.platform !== 'win32'}, async () => {
  const w = exchange(); w.resume();
  const {stage,joinClosed} = await fixture(w,true,'0102030405060709');
  assert.equal(stage,'network_mismatch');
  assert.equal(joinClosed,null);
});

test('PetSafe reads fresh telemetry only from the exact short ID, endpoint and transaction', {skip:process.platform !== 'win32'}, async () => {
  const w = exchange();
  w.resume(); w.shortIdentity(); w.mapping(); w.basic();
  w.unicast(0x104,1,12,0x62,[0x10,0x62,0,0x20,0],0x0960, () => {
    w.packet(0x104,1,12,[0x18,0x62,1,0x20,0,0,0x20,1],0x5678);
    w.packet(0x104,1,11,[0x18,0x62,1,0x20,0,0,0x20,2]);
    w.packet(0x104,1,12,[0x18,0x61,1,0x20,0,0,0x20,3]);
    w.packet(0x104,1,12,[0x18,0x62,1,0x20,0,0,0x20,56]);
  });
  w.unicast(0x104,0x101,12,0x63,[0x10,0x63,0,0,0]);
  w.packet(0x104,0x101,12,[0x18,0x63,1,0,0,0,0x30,1]);
  w.mapping();
  const {sent,trace,...result} = await fixture(w,true,network,'read');
  assert.deepEqual(result,{stage:'read_verified',network,joinOpened:null,joinClosed:null,ieee,endpoint:12,batteryVolts:5.6,lockState:'locked'});
});

test('PetSafe unlock uses a single APS-protected cluster command and separate confirmed lock readback', {skip:process.platform !== 'win32'}, async () => {
  const w = exchange();
  w.resume(); w.shortIdentity(); w.mapping(); w.basic(); w.mapping();
  w.unicast(0x104,0x101,12,0x62,[0x11,0x62,1]);
  w.packet(0x104,0x101,12,[0x19,0x62,1,0]);
  w.unicast(0x104,0x101,12,0x63,[0x10,0x63,0,0,0]);
  w.packet(0x104,0x101,12,[0x18,0x63,1,0,0,0,0x30,2]);
  w.mapping();
  const {sent,trace,...result} = await fixture(w,true,network,'unlock');
  assert.deepEqual(result,{stage:'command_verified',network,joinOpened:null,joinClosed:null,ieee,endpoint:12,batteryVolts:null,lockState:'unlocked'});
});

test('PetSafe denied unlock emits no application actuation or readback', {skip:process.platform !== 'win32'}, async () => {
  const w = exchange();
  w.resume(); w.shortIdentity(); w.mapping(); w.basic();
  const {stage,lockState} = await fixture(w,false,network,'unlock');
  assert.equal(stage,'authorization_denied');
  assert.equal(lockState,null);
});

test('PetSafe reports actual wrong-position readback without retrying lock', {skip:process.platform !== 'win32'}, async () => {
  const w = exchange();
  w.resume(); w.shortIdentity(); w.mapping(); w.basic(); w.mapping();
  w.unicast(0x104,0x101,12,0x62,[0x11,0x62,0]);
  w.packet(0x104,0x101,12,[0x19,0x62,0,0]);
  w.unicast(0x104,0x101,12,0x63,[0x10,0x63,0,0,0]);
  w.packet(0x104,0x101,12,[0x18,0x63,1,0,0,0,0x30,2]);
  w.mapping();
  const {stage,lockState} = await fixture(w,true,network,'lock');
  assert.equal(stage,'command_unconfirmed');
  assert.equal(lockState,'unlocked');
});

test('PetSafe never claims join was closed when v4 disagrees about the Trust Center policy', {skip:process.platform !== 'win32'}, async () => {
  const w = exchange();
  w.resume();
  w.command(0x22,[0],[0]);
  w.command(0x55,[0,3],[0]);
  w.command(0x56,[0],[0,1]);
  const {stage,joinClosed} = await fixture(w,true);
  assert.equal(stage,'join_close_unconfirmed');
  assert.equal(joinClosed,null);
});

test('Windows Zigbee authorization worker denies a stalled owner gate', {skip:process.platform !== 'win32'}, async () => {
  let requested = false;
  assert.equal(await runZigbeeWindows(String.raw`
[Console]::WriteLine('ROOST_ZIGBEE_FORMATION_GATE')
[Console]::Out.Flush()
[Console]::ReadLine()
`, undefined, 15_000, () => { requested = true; return new Promise(() => {}); }), 'deny');
  assert.equal(requested,true);
});

test('Zigbee connection reports hide the exact extended PAN', () => {
  const probe = {stage:'formation_verified',elapsed_ms:50,ezsp_version:4,network_state:'saved',network_identity:network} as const;
  const report = zigbeeTestReport('COM3',probe,true);
  assert.equal(report.details.network_state,'saved');
  assert.equal(JSON.stringify(report).includes(network),false);
});

test('PetSafe pairing makes room for a child only when the radio has none', {skip:process.platform !== 'win32'}, async () => {
  const w = exchange();
  w.resume(0); w.close(); w.key(); w.open(); w.close();
  const {stage,trace} = await fixture(w,true,network,'pair',0);
  assert.equal(stage,'no_device');
  assert.match(trace,/ child_slots=0>4 /);
});

test('PetSafe pairing names the step and status when the network does not resume', {skip:process.platform !== 'win32'}, async () => {
  const w = exchange();
  w.resume(6,0x93);
  const {stage,trace,joinOpened} = await fixture(w,true);
  assert.equal(stage,'network_unconfirmed');
  assert.equal(joinOpened,null);
  assert.equal(trace,'step=resume status=147 fault=none child_slots=6>6');
});
