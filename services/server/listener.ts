import { lookup } from 'node:dns/promises';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';

export const loopback = '127.0.0.1';

export async function httpsAddress(hostname: string) {
  if (hostname === 'localhost' || hostname === loopback) return loopback;
  const error = () => new Error('ROOST_URL must resolve to exactly one IPv4 address assigned to a local interface');
  const assigned = new Set(Object.values(networkInterfaces()).flatMap(interfaces =>
    (interfaces ?? []).filter(address => address.family === 'IPv4' && !address.internal).map(address => address.address)));
  const records = isIPv4(hostname) ? [{ address: hostname }] :
    await lookup(hostname, { family: 4, all: true }).catch(() => { throw error(); });
  const matches = new Set(records.map(record => record.address).filter(address => assigned.has(address)));
  if (matches.size !== 1) throw error();
  return [...matches][0];
}
