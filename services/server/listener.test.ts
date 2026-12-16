import assert from 'node:assert/strict';
import { networkInterfaces } from 'node:os';
import test from 'node:test';
import { httpsAddress } from './listener.js';

test('localhost HTTPS always uses IPv4 loopback', async () => {
  assert.equal(await httpsAddress('localhost'), '127.0.0.1');
  assert.equal(await httpsAddress('127.0.0.1'), '127.0.0.1');
});

test('direct HTTPS never binds a wildcard, nonlocal address, or unknown hostname', async () => {
  for (const host of ['0.0.0.0', '224.0.0.1', '192.0.2.1', 'roost.invalid']) {
    await assert.rejects(httpsAddress(host), /IPv4 address assigned to a local interface/);
  }
});

test('a configured interface address can be selected without a separate bind setting', async t => {
  const local = Object.values(networkInterfaces()).flat().find(address => address?.family === 'IPv4' && !address.internal);
  if (!local) return t.skip('No nonloopback IPv4 interface');
  assert.equal(await httpsAddress(local.address), local.address);
});
