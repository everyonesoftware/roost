import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import type { KasaAdapter } from './kasa.js';
import { startServer } from './main.js';

const discovery = '/api/v1/integrations/kasa/discover';
const networkList = '/api/v1/integrations/kasa/networks';
const credentials = { username: 'owner', password: 'roost synthetic passphrase only' };
const network = { id: 'fixture-ethernet', name: 'Ethernet', subnet: '192.168.73.0/24' };

test('only the owner can list server networks and submit an enumerated scope', async (context) => {
  const scratch = process.env.ROOST_TEST_TMP ?? resolve('.test-data');
  mkdirSync(scratch, {recursive: true});
  const dir = mkdtempSync(join(scratch, 'roost-kasa-networks-'));
  let enumerations = 0;
  const calls: [string | undefined, readonly string[] | undefined][] = [];
  const kasaAdapter: KasaAdapter = {
    listNetworks() { enumerations++; return [{...network, source: '192.168.73.42', destination: '192.168.73.255'}]; },
    async discover(address, networkIds) { calls.push([address, networkIds]); return []; },
    async read(): Promise<never> { throw new Error('unexpected device read'); },
    async power(): Promise<never> { throw new Error('unexpected power command'); },
  };
  const server = await startServer({dbPath: join(dir, 'private', 'roost.sqlite'), port: 0, kasaAdapter}).catch(error => {
    rmSync(dir, {recursive: true, force: true});
    throw error;
  });
  context.after(async () => {
    await server.close();
    rmSync(dir, {recursive: true, force: true});
  });
  const call = async (path: string, status: number, method = 'GET', body?: unknown, token?: string) => {
    const result = await fetch(server.url + path, {
      method,
      headers: {...(body === undefined ? {} : {'Content-Type': 'application/json'}), ...(token ? {Authorization: `Bearer ${token}`} : {})},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await result.text();
    assert.equal(result.status, status, `${method} ${path}: ${text}`);
    return {result, data: text ? JSON.parse(text) : undefined};
  };
  const token = async (path: string, status: number, username: string) => {
    const {result} = await call(path, status, 'POST', {...credentials, username});
    const session = result.headers.get('x-roost-session');
    assert.ok(session);
    return session;
  };
  const owner = await token('/api/v1/auth/setup', 201, 'owner');
  await call('/api/v1/accounts', 201, 'POST', {...credentials, username: 'member'}, owner);
  const member = await token('/api/v1/auth/sign-in', 200, 'member');
  await call(networkList, 401);
  await call(networkList, 403, 'GET', undefined, member);
  await call(discovery, 401, 'POST', {network_ids: [network.id]});
  await call(discovery, 403, 'POST', {network_ids: [network.id]}, member);
  assert.equal(enumerations, 0);
  assert.deepEqual(calls, []);

  assert.equal((await call(networkList, 405, 'POST', {}, owner)).result.headers.get('allow'), 'GET');
  assert.deepEqual((await call(networkList, 200, 'GET', undefined, owner)).data, {networks: [network]});
  for (const body of [
    {network_ids: [network.id], address: '192.168.73.24'}, {network_ids: []}, {network_ids: null},
    {network_ids: network.id}, {network_ids: [8]}, {network_ids: [network.id, network.id]},
    {network_ids: Array.from({length: 17}, (_, index) => `${network.id}-${index}`)},
    {network_ids: ['192.168.73.255']}, {network_ids: ['stale-selection']},
  ]) await call(discovery, 422, 'POST', body, owner);
  await call(discovery, 400, 'POST', {network_ids: [network.id], destination: '192.168.73.255'}, owner);
  assert.deepEqual(calls, []);

  const {data} = await call(discovery, 200, 'POST', {network_ids: [network.id]}, owner);
  assert.deepEqual(data.devices, []);
  assert.equal(typeof data.scan_id, 'string');
  await call(discovery, 200, 'POST', {}, owner);
  await call(discovery, 200, 'POST', {address: '192.168.73.24'}, owner);
  assert.deepEqual(calls, [[undefined, [network.id]], [undefined, undefined], ['192.168.73.24', undefined]]);

  // An injected pre-network adapter continues to handle legacy requests, but is
  // never asked to perform an unscoped scan in place of a selected network.
  delete kasaAdapter.listNetworks;
  assert.deepEqual((await call(networkList, 200, 'GET', undefined, owner)).data, {networks: []});
  await call(discovery, 422, 'POST', {network_ids: [network.id]}, owner);
  assert.equal(calls.length, 3);
  await call(discovery, 200, 'POST', {}, owner);
  assert.deepEqual(calls.at(-1), [undefined, undefined]);
});
