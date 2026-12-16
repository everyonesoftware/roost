import { request } from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';

const { ROOST_URL: url, ROOST_BIND_IP: address } = process.env;
if (url) {
  const origin = new URL(url);
  const probe = request({ hostname: address, servername: isIP(origin.hostname) ? '' : origin.hostname,
    checkServerIdentity: (_host, cert) => checkServerIdentity(origin.hostname, cert), port: origin.port || 443, path: '/healthz',
    headers: { Host: origin.host }, signal: AbortSignal.timeout(3000) }, response => {
    response.resume();
    if (response.statusCode !== 200) process.exitCode = 1;
  });
  probe.on('error', () => { process.exitCode = 1; });
  probe.end();
} else {
  await fetch('http://127.0.0.1:8080/healthz', { signal: AbortSignal.timeout(3000) })
    .then(response => { if (!response.ok) process.exitCode = 1; })
    .catch(() => { process.exitCode = 1; });
}
