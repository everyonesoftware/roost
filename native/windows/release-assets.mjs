import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const packager = '1.2.161';
export const manifestName = 'build.windows.json';
export const hostedLifecycle = 'github-hosted-windows-install-use-uninstall';
export const hash = (bytes, algorithm = 'sha256') => createHash(algorithm).update(bytes).digest('hex');
const bundleMarker = Buffer.from('94f0b17b6893e02937eb34ef53aae7d42b54f5707ef5d6f57854983e5e94ed7d', 'hex');

export function names(version, sha) {
  assert.match(version, /^0\.1\.[1-9]\d*$/);
  assert.ok(Number(version.split('.')[2]) <= 65534, 'Version exceeds Windows limit');
  assert.match(sha, /^[0-9a-f]{40}$/);
  return {
    setup: `Roost-${version}-win-x64-Setup.exe`,
    full: `Roost-${version}-win-x64-full.nupkg`,
    feed: 'releases.win-x64.json',
    legacy: 'RELEASES-win-x64',
  };
}

export async function exactDirectory(directory, expected) {
  const entries = await readdir(directory, { withFileTypes: true });
  assert.ok(entries.every(entry => entry.isFile()), 'Release directory must contain only regular files');
  assert.deepEqual(entries.map(entry => entry.name).sort(), [...expected].sort(), 'Unexpected release inventory');
}

function executable(bytes, label, x64 = true) {
  assert.ok(bytes.length > 64 && bytes.readUInt16LE(0) === 0x5a4d, `${label}: missing DOS header`);
  const pe = bytes.readUInt32LE(0x3c);
  assert.ok(pe >= 64 && pe + 6 <= bytes.length && bytes.readUInt32LE(pe) === 0x4550, `${label}: invalid PE header`);
  if (x64) assert.equal(bytes.readUInt16LE(pe + 4), 0x8664, `${label}: expected AMD64`);
}

async function inspectPackage(directory, version, files) {
  // System32 tar is bsdtar and supports ZIP. Ubuntu's shared publisher has Info-ZIP.
  const file = resolve(directory, files.full);
  const zip = (entry) => {
    const windows = process.platform === 'win32';
    const program = windows ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'unzip';
    const args = windows ? (entry ? ['-xOf', file, entry] : ['-tf', file]) : (entry ? ['-p', file, entry] : ['-Z1', file]);
    return execFileSync(program, args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  };
  const entries = zip().toString().trimEnd().split(/\r?\n/);
  assert.deepEqual(entries.sort(), [
    '[Content_Types].xml', '_rels/.rels', 'Roost.nuspec', 'lib/app/Roost.exe',
    'lib/app/Roost_ExecutionStub.exe', 'lib/app/Squirrel.exe', 'lib/app/sq.version',
  ].sort(), 'Unexpected package entries');
  const nuspec = zip('Roost.nuspec');
  assert.deepEqual(zip('lib/app/sq.version'), nuspec, 'Installed manifest differs from package nuspec');
  const xml = nuspec.toString();
  assert.match(xml, /<package xmlns="http:\/\/schemas\.microsoft\.com\/packaging\/2010\/07\/nuspec\.xsd">\s*<metadata>[\s\S]*<\/metadata>\s*<\/package>\s*$/);
  for (const [key, expected] of Object.entries({
    id: 'Roost', title: 'Roost', authors: 'EveryoneSoftware', version, channel: 'win-x64', mainExe: 'Roost.exe',
    os: 'win', rid: 'win-x64', machineArchitecture: 'x64', shortcutLocations: 'StartMenu', shortcutAumid: 'velopack.Roost',
  })) {
    const values = [...xml.matchAll(new RegExp(`<${key}>([^<]*)</${key}>`, 'g'))].map(match => match[1]);
    assert.deepEqual(values, [expected], `Invalid nuspec ${key}`);
  }
  const app = zip('lib/app/Roost.exe');
  executable(app, 'Roost.exe');
  assert.ok(app.includes(`<meta name="roost-version" content="${version}">`), 'Roost.exe is missing its embedded release version');
  return { size: app.length, sha256: hash(app) };
}

async function inspect(directory, version, sha, included) {
  const files = names(version, sha);
  await exactDirectory(directory, [...Object.values(files), ...included]);
  const [setup, full, feed, legacy] = await Promise.all(Object.values(files).map(name => readFile(join(directory, name))));
  // The upstream unsigned Setup stub is x86; the app payload must be x64.
  executable(setup, 'Setup', false);
  const marker = setup.indexOf(bundleMarker);
  assert.ok(marker >= 16 && setup.indexOf(bundleMarker, marker + bundleMarker.length) === -1, 'Invalid Setup bundle marker');
  const offset = Number(setup.readBigUInt64LE(marker - 16));
  const length = Number(setup.readBigUInt64LE(marker - 8));
  assert.ok(offset > marker && length === full.length && offset + length === setup.length, 'Invalid Setup bundle range');
  assert.ok(setup.subarray(offset, offset + length).equals(full), 'Setup embeds different package bytes');
  const sha1 = hash(full, 'sha1').toUpperCase();
  const sha256 = hash(full).toUpperCase();
  assert.deepEqual(JSON.parse(feed), { Assets: [{
    PackageId: 'Roost', Version: version, Type: 'Full', FileName: files.full, SHA1: sha1, SHA256: sha256, Size: full.length,
  }] }, 'Invalid Velopack JSON feed');
  // The pinned legacy writer uses a UTF-8 BOM; validate its one record without rewriting the feed.
  assert.equal(legacy.toString().replace(/^\uFEFF/, '').trimEnd(), `${sha1} ${files.full} ${full.length}`, 'Invalid Velopack RELEASES feed');
  const assets = Object.fromEntries(Object.values(files).map((name, index) => {
    const bytes = [setup, full, feed, legacy][index];
    return [name, { size: bytes.length, sha256: hash(bytes) }];
  }));
  return { files, assets, native: await inspectPackage(directory, version, files) };
}

export async function recordBuild(directory, version, sha, executablePath, lifecycle) {
  assert.ok([hostedLifecycle, 'local-pack-only'].includes(lifecycle));
  const { files, assets, native } = await inspect(directory, version, sha, []);
  const app = await readFile(executablePath);
  assert.deepEqual(native, { size: app.length, sha256: hash(app) }, 'Package payload differs from the native build');
  const checksum = `${files.setup}.sha256`;
  const checksumBytes = Buffer.from(`${assets[files.setup].sha256}  ${files.setup}\n`);
  await writeFile(join(directory, checksum), checksumBytes, { flag: 'wx' });
  assets[checksum] = { size: checksumBytes.length, sha256: hash(checksumBytes) };
  const manifest = { schema: 1, version, sourceSha: sha, packager, lifecycle, native, assets };
  await writeFile(join(directory, manifestName), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
  return manifest;
}

export async function verifyBuild(directory, version, sha, { localCheck = false } = {}) {
  const checksum = `${names(version, sha).setup}.sha256`;
  const { files, assets, native } = await inspect(directory, version, sha, [checksum, manifestName]);
  const checksumBytes = await readFile(join(directory, checksum));
  assert.equal(checksumBytes.toString(), `${assets[files.setup].sha256}  ${files.setup}\n`, 'Invalid installer checksum');
  assets[checksum] = { size: checksumBytes.length, sha256: hash(checksumBytes) };
  const lifecycle = localCheck ? 'local-pack-only' : hostedLifecycle;
  const manifest = JSON.parse(await readFile(join(directory, manifestName), 'utf8'));
  assert.deepEqual(manifest, { schema: 1, version, sourceSha: sha, packager, lifecycle, native, assets }, 'Windows manifest identity, lifecycle, or byte inventory mismatch');
  return { download: files.setup, checksum, assets: [...Object.keys(assets), manifestName] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  assert.equal(process.argv.length, 7, 'Expected directory, version, source SHA, native executable and lifecycle');
  const [directory, version, sha, executablePath, lifecycle] = process.argv.slice(2);
  await recordBuild(directory, version, sha, executablePath, lifecycle);
  await verifyBuild(directory, version, sha, { localCheck: lifecycle === 'local-pack-only' });
}
