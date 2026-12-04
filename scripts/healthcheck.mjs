import { request } from 'node:https';

const { ROOST_TAILSCALE_HOST: host, ROOST_TAILSCALE_IP: address } = process.env;
if (host && address) {
  const probe = request({ hostname: address, servername: host, port: 8080, path: '/healthz',
    headers: { Host: `${host}:8080` }, signal: AbortSignal.timeout(3000) }, response => {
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
