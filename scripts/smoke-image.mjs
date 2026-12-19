import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';

const [image, version] = process.argv.slice(2);
if (!image) throw new Error('Usage: node scripts/smoke-image.mjs IMAGE [VERSION]');
const name = `roost-smoke-${randomBytes(6).toString('hex')}`;
const volume = `${name}-data`;
const password = randomBytes(24).toString('hex');
let externalOrigin = '';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 25000 }).trim();
const probe = `const [route,method,body,token,origin]=process.argv.slice(1);
const req=require('node:http').request('http://127.0.0.1:8080'+route,{method,signal:AbortSignal.timeout(3000),
headers:{...(origin&&{Host:new URL(origin).host,Origin:origin}),...(body&&{'Content-Type':'application/json'}),...(token&&{Authorization:'Bearer '+token})}},async r=>{
let text='';r.setEncoding('utf8');for await(const chunk of r)text+=chunk;
console.log(JSON.stringify({status:r.statusCode,body:route==='/'?text:JSON.parse(text),token:r.headers['x-roost-session']}));});
req.on('error',()=>process.exitCode=1);req.end(body||undefined);`;
const request = (route, method = 'GET', body, token = '', origin = externalOrigin) => {
  // Send disposable credentials over stdin of the probe, not its command line.
  const input = JSON.stringify([route, method, body === undefined ? '' : JSON.stringify(body), token, origin]);
  const script = `process.argv.splice(1,0,...JSON.parse(require('node:fs').readFileSync(0,'utf8')));${probe}`;
  return JSON.parse(execFileSync('docker', ['exec', '-i', name, 'node', '-e', script], { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 10000 }));
};
async function launch() {
  docker('run', '-d', '--name', name, '--network', process.env.ROOST_SMOKE_NETWORK ?? 'none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges:true', '--mount', `type=volume,src=${volume},dst=/data`, ...(externalOrigin ? ['-e', `ROOST_URL=${externalOrigin}`] : []), image);
  for (let i = 0; i < 25; i++) {
    try { if (request('/healthz').status === 200) return; } catch { /* still starting */ }
    await wait(250);
  }
  throw new Error(`Image never became ready: ${docker('logs', name)}`);
}
function expect(route, status, method, body, token, origin) {
  const result = request(route, method, body, token, origin);
  assert.equal(result.status, status, `${method ?? 'GET'} ${route}`);
  return result;
}
try {
  docker('volume', 'create', volume);
  await launch();
  if (version) {
    const { body } = expect('/', 200);
    assert.equal(body.match(/<meta name="roost-version" content="([^"]*)">/)?.[1], version);
  }
  if (process.env.ROOST_SMOKE_NETWORK === 'host') {
    assert.equal((await fetch('http://127.0.0.1:8080/healthz')).status, 200);
  }
  const api = '/api/v1';
  const credentials = { username: 'owner', password };
  assert.deepEqual(expect(`${api}/auth/setup`, 200).body, { needs_setup: true });
  expect(`${api}/devices`, 401);
  const { token } = expect(`${api}/auth/setup`, 201, 'POST', credentials);
  assert.ok(token);
  const managedUrl = 'https://roost-managed.example.test:8443';
  const settings = `${api}/settings/allowed-urls`;
  expect('/', 403, 'GET', undefined, '', managedUrl);
  assert.deepEqual(expect(settings, 200, 'POST', { url: managedUrl }, token, 'http://127.0.0.1:8080').body.managed_urls, [managedUrl]);
  expect('/', 200, 'GET', undefined, '', managedUrl);
  expect(`${api}/devices`, 401, 'GET', undefined, '', managedUrl);
  const device = { id: 'hall', name: 'Hall', provider: 'mysa', kind: 'thermostat' };
  expect(`${api}/devices`, 201, 'POST', device, token);
  docker('stop', name);
  docker('rm', name);
  externalOrigin = 'https://roost.example.com';
  await launch();
  docker('exec', name, 'node', 'scripts/healthcheck.mjs');
  assert.deepEqual(expect(`${api}/auth/setup`, 200).body, { needs_setup: false });
  const login = expect(`${api}/auth/sign-in`, 200, 'POST', credentials);
  assert.ok(login.token);
  assert.deepEqual(expect(settings, 200, 'GET', undefined, login.token).body, {fixed_urls:[externalOrigin], managed_urls:[managedUrl]});
  expect('/', 200, 'GET', undefined, '', managedUrl);
  assert.equal(expect(`${api}/devices`, 200, 'GET', undefined, login.token).body[0].id, device.id);
  console.log('Container smoke passed: owner setup, anonymous denial, and sign-in through the HTTP backend with an external HTTPS origin.');
} catch (error) {
  try { console.error(docker('logs', name)); } catch { /* no container */ }
  throw error;
} finally {
  try { docker('rm', '-f', name); } catch { /* no container */ }
  docker('volume', 'rm', volume);
}
