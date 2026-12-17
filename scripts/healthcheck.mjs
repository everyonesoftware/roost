import { request } from 'node:http';
import { listenerPort } from '../dist/port.js';
import { configuredOrigins } from '../dist/origins.js';

const port = listenerPort();
const host = configuredOrigins()[0]?.host ?? `127.0.0.1:${port}`;
const probe = request({ hostname: '127.0.0.1', port, path: '/healthz',
  headers: { Host: host }, signal: AbortSignal.timeout(3000) }, response => {
  response.resume();
  if (response.statusCode !== 200) process.exitCode = 1;
});
probe.on('error', () => { process.exitCode = 1; });
probe.end();
