// The service build places this file next to the compiled production backend.
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { startServer } from './main.js';
import { configuredOrigins } from './origins.js';

const upgradeHold = new URL('../.upgrade-hold', import.meta.url);
function maintenance() {
  try { lstatSync(upgradeHold); return true; }
  catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error; // The backend treats lookup failures as an active hold.
  }
}

async function run() {
  const [dir] = process.argv.slice(2);
  if (process.argv.length !== 3 || !isAbsolute(dir)) throw new Error('Expected one absolute service data directory');
  const settings = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'));
  if (!settings || typeof settings !== 'object' || Array.isArray(settings) ||
      Object.keys(settings).some(key => key !== 'port' && key !== 'origins')) {
    throw new Error('Invalid service settings');
  }
  const { port = 8080, origins: external = [] } = settings;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Array.isArray(external) ||
      external.some(value => typeof value !== 'string' || !value || value.includes(','))) {
    throw new Error('Invalid service port or origins');
  }
  // Even local first-run setup requires a grant; loopback isn't a Windows user boundary.
  const origins = configuredOrigins([`http://127.0.0.1:${port}`, ...external].join(','));
  const stopped = new Promise((resolve, reject) => {
    process.stdin.once('end', resolve).once('error', reject).resume();
  });
  // Ensure early input errors don't become unhandled during database startup.
  void stopped.catch(() => {});
  const server = await startServer({
    dbPath: join(dir, 'roost.sqlite'), port, origins, windowsServiceOwnerSetup: true, maintenance,
  });
  try {
    process.stdout.write('ROOST_READY\n');
    await stopped;
  } finally {
    await server.close();
  }
}

try { await run(); }
catch (error) {
  // Never log startup inputs, paths, SQLite contents, or the owner grant.
  console.error('Roost service backend could not start or shut down:', error instanceof Error ? error.name : 'unknown error');
  process.exitCode = 1;
  process.stdin.pause();
}
