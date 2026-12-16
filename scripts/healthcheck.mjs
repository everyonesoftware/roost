import { request } from 'node:https';

const { ROOST_URL: url, ROOST_TAILSCALE_HOST: host, ROOST_TAILSCALE_IP: address } = process.env;
if (url || host) {
  const origin = new URL(url || `https://${host}:8080`);
  const probe = request({ hostname: address, servername: origin.hostname, port: origin.port || 443, path: '/healthz',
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
