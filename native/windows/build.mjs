import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nativeAccountScript } from './setup-bridge.mjs';

const directory = fileURLToPath(new URL('.', import.meta.url));
const output = process.argv[2] ? resolve(process.argv[2]) : resolve(directory, 'out', 'Roost.exe');
const go = process.env.ROOST_GO ?? 'go';
const version = process.env.ROOST_BUILD_VERSION ?? '';
if (version && !/^0\.1\.[1-9]\d*$/.test(version)) throw new Error('Invalid Roost build version');
const assets = new URL('./assets/', import.meta.url);
const sources = new URL('../../services/server/web/', import.meta.url);
await mkdir(assets, { recursive: true });
await mkdir(dirname(output), { recursive: true });
for (const name of ['accounts.html', 'accounts.css', 'accounts.js']) {
  let content = await readFile(new URL(name, sources), 'utf8');
  if (name === 'accounts.html') {
    const slot = '<meta name="roost-version" content="">';
    const metadata = `<meta name="roost-version" content="${version}">`;
    if (content.includes(slot)) content = content.replace(slot, metadata);
    else if (version) {
      if (!content.includes('</head>')) throw new Error('Roost page has no closing head tag');
      content = content.replace('</head>', `  ${metadata}\n</head>`);
    }
  } else if (name === 'accounts.js') content = nativeAccountScript(content);
  await writeFile(new URL(name, assets), content);
}
const result = spawnSync(go, ['build', '-trimpath', '-ldflags=-H=windowsgui', '-o', output, '.'], {
  cwd: directory,
  env: { ...process.env, GOOS: 'windows', GOARCH: 'amd64', CGO_ENABLED: '0' },
  stdio: 'inherit',
});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
console.log(output);
