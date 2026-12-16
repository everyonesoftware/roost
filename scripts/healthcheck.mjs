import { request } from 'node:http';

const host = process.env.ROOST_URL ? new URL(process.env.ROOST_URL).host : '127.0.0.1:8080';
const probe = request({ hostname: '127.0.0.1', port: 8080, path: '/healthz',
  headers: { Host: host }, signal: AbortSignal.timeout(3000) }, response => {
  response.resume();
  if (response.statusCode !== 200) process.exitCode = 1;
});
probe.on('error', () => { process.exitCode = 1; });
probe.end();
