import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serviceAccountScript } from './setup-bridge.mjs';

const windows = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(windows, '../..');
const output = resolve(process.argv[2] ?? join(windows, 'out', 'service'));
const version = process.env.ROOST_BUILD_VERSION ?? '';
if (process.argv.length > 3 || (version && !/^0\.1\.[1-9]\d*$/.test(version))) throw new Error('Invalid service build arguments');
const [major, minor] = process.versions.node.split('.').map(Number);
if (process.platform !== 'win32' || process.arch !== 'x64' || major !== 24 || minor < 15) {
  throw new Error('Build the service on Windows x64 with Node.js 24.15 or newer in the 24.x line');
}
const go = process.env.ROOST_GO ?? 'go';
const npmCli = process.env.npm_execpath ?? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
function run(file, args, cwd, env = process.env) {
  const result = spawnSync(file, args, { cwd, env, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${file} exited with status ${result.status}`);
}

await mkdir(dirname(output), { recursive: true });
const staging = await mkdtemp(join(dirname(output), '.roost-service-'));
try {
  const backend = join(staging, 'backend');
  const runtime = join(staging, 'runtime');
  await mkdir(backend);
  await mkdir(runtime);
  run(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.json', '--outDir', backend], root);
  for (const entry of await readdir(backend)) if (entry.endsWith('.test.js')) await rm(join(backend, entry));
  for (const file of ['package.json', 'package-lock.json']) await copyFile(join(root, file), join(backend, file), constants.COPYFILE_EXCL);
  // The service imports modules directly and does not use npm command shims.
  // Keep the installer input a regular tree with no dependency-created links.
  run(process.execPath, [npmCli, 'ci', '--omit=dev', '--ignore-scripts', '--no-bin-links'], backend);
  await cp(join(root, 'services', 'server', 'web'), join(backend, 'web'), { recursive: true });
  const page = join(backend, 'web', 'accounts.html');
  const script = join(backend, 'web', 'accounts.js');
  if (version) {
    const html = await readFile(page, 'utf8');
    const slot = '<meta name="roost-version" content="">';
    const metadata = `<meta name="roost-version" content="${version}">`;
    if (html.includes(slot)) await writeFile(page, html.replace(slot, metadata));
    else if (html.includes('</head>')) await writeFile(page, html.replace('</head>', `  ${metadata}\n</head>`));
    else throw new Error('Roost page has no closing head tag');
  }
  await writeFile(script, serviceAccountScript(await readFile(script, 'utf8')));
  await copyFile(join(windows, 'service.mjs'), join(backend, 'service.mjs'), constants.COPYFILE_EXCL);
  await copyFile(process.execPath, join(runtime, 'node.exe'), constants.COPYFILE_EXCL);
  await copyFile(join(dirname(process.execPath), 'LICENSE'), join(runtime, 'LICENSE'), constants.COPYFILE_EXCL);
  for (const file of ['service-install.ps1', 'SERVICE.md']) {
    await copyFile(join(windows, file), join(staging, file), constants.COPYFILE_EXCL);
  }
  const target = { ...process.env, GOOS: 'windows', GOARCH: 'amd64', CGO_ENABLED: '0' };
  run(go, ['build', '-trimpath', '-o', join(staging, 'RoostService.exe'), './servicehost'], windows, target);
  run(go, ['build', '-trimpath', '-ldflags=-H=windowsgui', '-o', join(staging, 'RoostTray.exe'), './trayapp'], windows, target);
  await rename(staging, output);
} finally {
  await rm(staging, { recursive: true, force: true });
}
console.log(output);
