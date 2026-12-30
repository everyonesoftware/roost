import test from 'node:test';
import assert from 'node:assert/strict';
import {check} from './check-dog-door.mjs';
import {runZigbeeWindows} from '../services/server/zigbee.ts';

test('pairing preflight never requests formation, pairing, or control', async () => {
  const target = {port:'COM5',model:'fixture',instanceId:'private'};
  const api = {
    createZigbeeDiscovery: () => async () => ({coordinators:[target]}),
    testZigbeeConnection: async (t, resume, create) => {
      assert.deepEqual([t,resume,create],[target,true,false]);
      return {stage:'network_checked',network_state:'saved',network_identity:'0102030405060708',ezsp_version:4,stack_version:0x5410};
    },
    runZigbeeWindows: async (source,env) => {
      assert.equal(env.ROOST_ZIGBEE_PORT,'COM5');
      assert.match(source,/getCurrentSecurityState/);
      assert.doesNotMatch(source,/link\.Command\(0x(?:20|22|68)|link\.Command\(0x55,(?!\s*new byte\[\] \{0,3\})|PetSafeDevice\(link/);
      return JSON.stringify({security:'hashed_link_keys',children:0,neighbors:1});
    },
  };
  const result = await check(['--resume','--preflight'],api);
  assert.equal(result.security,'hashed_link_keys');
  assert.equal(result.directChildren,0);
  assert.equal(result.neighbors,1);
  assert.equal(result.pairing,'not attempted');
  assert.doesNotMatch(JSON.stringify(result),/private|01020304/);
  api.runZigbeeWindows = async () => '"unexpected"';
  assert.equal((await check(['--resume','--preflight'],api)).security,'unconfirmed');
  api.runZigbeeWindows = async () => JSON.stringify({children:null,neighbors:255});
  const incomplete = await check(['--resume','--preflight'],api);
  assert.equal(incomplete.directChildren,'unknown');
  assert.equal(incomplete.neighbors,'unknown');
  await assert.rejects(check(['--resume','--preflight','extra'],api));
});

test('reduced Windows preflight worker compiles without opening a serial device', {skip:process.platform !== 'win32'}, async () => {
  const target = {port:'COM5',instanceId:'fixture',model:'fixture'};
  await check(['--resume','--preflight'],{
    createZigbeeDiscovery:() => async () => ({coordinators:[target]}),
    testZigbeeConnection:async () => ({stage:'network_checked',network_state:'saved',network_identity:'0102030405060708',ezsp_version:4,stack_version:0x5410}),
    async runZigbeeWindows(source) {
      const invoke = source.indexOf('\n$r = [RoostSerialInventory]::Probe(');
      assert.ok(invoke > 0);
      assert.equal(await runZigbeeWindows(source.slice(0,invoke) + '\n"compiled"\n',undefined,25_000),'compiled');
      return '{}';
    },
  });
});
