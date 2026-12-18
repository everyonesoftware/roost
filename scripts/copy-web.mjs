import { cp, readFile, writeFile } from 'node:fs/promises';

const version = process.env.ROOST_BUILD_VERSION ?? '';
if (version && !/^0\.1\.[1-9]\d*$/.test(version)) throw new Error('Invalid Roost build version');
const output = new URL('../dist/web/', import.meta.url);
await cp(new URL('../services/server/web/', import.meta.url), output, { recursive: true });
const page = new URL('accounts.html', output);
const html = await readFile(page, 'utf8');
const slot = '<meta name="roost-version" content="">';
if (!html.includes(slot)) throw new Error('Roost build version slot is missing');
if (version) await writeFile(page, html.replace(slot, `<meta name="roost-version" content="${version}">`));
