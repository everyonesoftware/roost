import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import { verifyBuild } from './service-release.mjs';

const version = '0.1.17';
const sha = 'a'.repeat(40);
const hosted = 'github-hosted-windows-service-setup-exe-install-use-uninstall';
const local = 'local-pack-only';
const download = `Roost-${version}-win-x64-Service-Setup.exe`;
const checksum = `${download}.sha256`;
const metadata = 'build.windows.json';
const hook = fileURLToPath(new URL('./prepare-release.mjs', import.meta.url));
const recorder = fileURLToPath(new URL('./service-release.mjs', import.meta.url));

const run = (script, ...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const prepare = (input, stage, { requestedVersion = version, source = sha, tag = `v${requestedVersion}` } = {}) =>
  run(hook, input, stage, requestedVersion, source, tag);
function succeeded(result) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}
function refused(result, message) {
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, message);
}

function pe(machine = 0x8664, subsystem = 3) {
  const bytes = Buffer.alloc(1024);
  bytes.write('MZ');
  bytes.writeUInt32LE(64, 60);
  bytes.write('PE\0\0', 64);
  bytes.writeUInt16LE(machine, 68);
  bytes.writeUInt16LE(1, 70);
  bytes.writeUInt16LE(240, 84);
  bytes.writeUInt16LE(2, 86);
  bytes.writeUInt16LE(0x20b, 88);
  bytes.writeUInt32LE(512, 148); // SizeOfHeaders
  bytes.writeUInt16LE(subsystem, 156);
  bytes.writeUInt32LE(512, 344); // first section SizeOfRawData
  bytes.writeUInt32LE(512, 348); // first section PointerToRawData
  return bytes;
}

function payload() {
  return [
    ['RoostService.exe', pe()], ['runtime/node.exe', pe()], ['runtime/LICENSE', 'Node license'],
    ['SERVICE.md', '# Roost Windows Service'], ['service-install.ps1', 'param([switch]$Install, [switch]$Uninstall)'],
    ['RoostTray.exe', pe(0x8664, 2)],
    ...['service.mjs', 'main.js', 'automation-home.js', 'daikin-home.js', 'daikin.js', 'home.js', 'http.js', 'kasa-home.js', 'kasa.js', 'local-auth.js', 'mysa.js', 'mysa-home.js', 'operational-logs.js', 'origins.js', 'petsafe-zigbee.js', 'port.js', 'storage.js', 'zigbee.js', 'zigbee-herdsman.js', 'web/accounts.js', 'web/accounts.css'].map(name => [`backend/${name}`, 'fixture']),
    ['backend/package.json', '{"name":"roost","type":"module","dependencies":{"better-auth":"1.0.0"}}'],
    ['backend/package-lock.json', '{}'],
    ['backend/node_modules/better-auth/package.json', '{"name":"better-auth","version":"1.0.0"}'],
    ['backend/node_modules/better-auth/dist/index.mjs', 'export {};'],
    ['backend/web/accounts.html', `<meta name="roost-version" content="${version}">`],
    ['backend/schedule-home.js', 'fixture'], ['backend/schedule-solar.js', 'fixture'],
    ['backend/state-automation-home.js', 'fixture'], ['backend/state-automation-rules.js', 'fixture'],
  ];
}

// Build fixtures without a platform-specific archiver; the reader runs as a real CLI.
function zip(files) {
  const locals = [], directory = [];
  let offset = 0, length = 0;
  files.forEach(([name, data, { mode, localName = name, descriptor = false, localOffset, badCrc = false } = {}], index) => {
    const path = Buffer.from(name), localPath = Buffer.from(localName), contents = Buffer.from(data);
    const method = index % 2 && contents.length ? 8 : 0;
    const compressed = method ? deflateRawSync(contents) : contents;
    const crc = (crc32(contents) ^ Number(badCrc)) >>> 0;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(descriptor ? 8 : 0, 6);
    header.writeUInt16LE(method, 8);
    if (!descriptor) {
      header.writeUInt32LE(crc, 14);
      header.writeUInt32LE(compressed.length, 18);
      header.writeUInt32LE(contents.length, 22);
    }
    header.writeUInt16LE(localPath.length, 26);
    const record = Buffer.alloc(descriptor ? 16 : 0);
    if (descriptor) {
      record.writeUInt32LE(0x08074b50);
      record.writeUInt32LE(crc, 4);
      record.writeUInt32LE(compressed.length, 8);
      record.writeUInt32LE(contents.length, 12);
    }
    locals.push(header, localPath, compressed, record);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(mode ? 0x314 : 20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(descriptor ? 8 : 0, 8);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(compressed.length, 20);
    entry.writeUInt32LE(contents.length, 24);
    entry.writeUInt16LE(path.length, 28);
    if (mode) entry.writeUInt32LE(mode * 65536, 38);
    entry.writeUInt32LE(localOffset ?? offset, 42);
    directory.push(entry, path);
    length += entry.length + path.length;
    offset += header.length + localPath.length + compressed.length + record.length;
  });
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...directory, end]);
}

function setup(archive, stub = pe()) {
  const footer = Buffer.alloc(24);
  footer.writeBigUInt64LE(BigInt(archive.length));
  footer.write('ROOSTSERVICEZIP1', 8, 'ascii');
  return Buffer.concat([stub, archive, footer]);
}

async function fixture(t, entries = payload()) {
  const root = await mkdtemp(join(process.env.ROOST_TEST_RELEASE_TMP ?? process.env.TMPDIR ?? tmpdir(), 'roost-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, 'input');
  await mkdir(input);
  const archive = zip(entries);
  const executable = setup(archive);
  await writeFile(join(input, download), executable);
  return { input, stage: join(root, 'stage'), executable, archive };
}

test('recorder and publish hook stage only the exact hosted service inventory', async t => {
  const { input, stage, executable } = await fixture(t, [
    ...payload(), ['backend/node_modules/', ''], ['backend/node_modules/.package-lock.json', '{}', { descriptor: true }],
  ]);
  succeeded(run(recorder, input, version, sha, hosted));
  const result = prepare(input, stage);
  succeeded(result);
  assert.deepEqual(JSON.parse(result.stdout), { download, checksum });
  assert.deepEqual((await readdir(stage)).sort(), [download, checksum, metadata].sort());
  assert.equal(await readFile(join(stage, checksum), 'utf8'), `${sha256(executable)}  ${download}\n`);
  const manifest = JSON.parse(await readFile(join(stage, metadata), 'utf8'));
  assert.equal(manifest.lifecycle, hosted);
  assert.deepEqual(manifest.assets[download], { size: executable.length, sha256: sha256(executable) });
  for (const file of [download, checksum, metadata]) assert.deepEqual(await readFile(join(stage, file)), await readFile(join(input, file)));
  refused(prepare(input, stage), /inventory/);
});

test('local builds record but cannot stage for publication', async t => {
  const { input, stage } = await fixture(t);
  succeeded(run(recorder, input, version, sha, local));
  assert.equal(JSON.parse(await readFile(join(input, metadata), 'utf8')).lifecycle, local);
  refused(prepare(input, stage), /lifecycle/);
  const previous = 'github-hosted-windows-service-install-use-uninstall';
  const manifest = JSON.parse(await readFile(join(input, metadata), 'utf8'));
  await writeFile(join(input, metadata), JSON.stringify({ ...manifest, lifecycle: previous }));
  refused(prepare(input, stage), /lifecycle/);
  refused(run(recorder, input, version, sha, previous), /lifecycle/);
});

test('recorder rejects a hard-linked candidate EXE', async t => {
  const { input, stage } = await fixture(t);
  await link(join(input, download), stage);
  refused(run(recorder, input, version, sha, hosted), /independent regular release file/);
});

test('publisher rejects wrong tag, source, version, checksums, and extra release files', async t => {
  const { input, stage, executable } = await fixture(t);
  succeeded(run(recorder, input, version, sha, hosted));
  refused(prepare(input, stage, { tag: `v${version}-wrong` }), /release tag/);
  refused(prepare(input, stage, { source: 'b'.repeat(40) }), /identity/);
  refused(prepare(input, stage, { requestedVersion: '0.1.18' }), /inventory/);
  const legacyName = join(input, `Roost-${version}-win-x64-Setup.exe`);
  await writeFile(legacyName, 'old preview');
  refused(prepare(input, stage), /inventory/);
  await rm(legacyName);
  const previousName = join(input, `Roost-${version}-win-x64-Service.zip`);
  await writeFile(previousName, 'old service zip');
  refused(prepare(input, stage), /inventory/);
  await rm(previousName);
  await writeFile(join(input, checksum), `${'0'.repeat(64)}  ${download}\n`);
  refused(prepare(input, stage), /checksum/);
  const modified = setup(zip([...payload(), ['backend/node_modules/.package-lock.json', '{}']]));
  assert.notEqual(sha256(modified), sha256(executable));
  await writeFile(join(input, download), modified);
  await writeFile(join(input, checksum), `${sha256(modified)}  ${download}\n`);
  refused(prepare(input, stage), /byte inventory/);
});

test('independent extraction writes the exact embedded ZIP bytes without overwriting a file', async t => {
  const { input, stage, archive } = await fixture(t);
  succeeded(run(recorder, '--extract-embedded-zip', join(input, download), version, stage));
  assert.deepEqual(await readFile(stage), archive);
  refused(run(recorder, '--extract-embedded-zip', join(input, download), version, stage), /EEXIST/);
});

for (const [title, change, error] of [
  ['bare ZIP', (exe, archive) => archive, /setup footer/i],
  ['bytes after the footer', exe => Buffer.concat([exe, Buffer.from([0])]), /setup footer/i],
  ['wrong magic', exe => { exe[exe.length - 1] ^= 1; return exe; }, /setup footer/i],
  ['zero ZIP length', exe => { exe.writeBigUInt64LE(0n, exe.length - 24); return exe; }, /embedded ZIP length/i],
  ['oversized ZIP length', exe => { exe.writeBigUInt64LE(1n << 60n, exe.length - 24); return exe; }, /embedded ZIP length/i],
  ['ZIP length off by one', (exe, archive) => { exe.writeBigUInt64LE(BigInt(archive.length + 1), exe.length - 24); return exe; }, /PE section|ZIP central directory/i],
  ['wrong setup PE machine', (exe, archive) => setup(archive, pe(0x14c)), /setup.*AMD64/i],
  ['missing setup PE signature', (exe, archive) => setup(archive, Buffer.alloc(1024)), /setup.*invalid PE/i],
  ['section extending into the ZIP', exe => { exe.writeUInt32LE(513, 344); return exe; }, /setup.*PE section/i],
]) {
  test(`recorder rejects ${title}`, async t => {
    const { input, executable, archive } = await fixture(t);
    await writeFile(join(input, download), change(executable, archive));
    refused(run(recorder, input, version, sha, hosted), error);
    assert.deepEqual(await readdir(input), [download]);
  });
}

for (const [title, change, error] of [
  ['missing installer', files => files.filter(([name]) => name !== 'service-install.ps1'), /missing.*service-install/i],
  ['missing runtime', files => files.filter(([name]) => name !== 'runtime/node.exe'), /missing.*node\.exe/i],
  ['missing backend', files => files.filter(([name]) => name !== 'backend/service.mjs'), /missing.*service\.mjs/i],
  ['missing state automation evaluator', files => files.filter(([name]) => name !== 'backend/state-automation-rules.js'), /missing.*state-automation-rules\.js/i],
  ['missing bundled dependency', files => files.filter(([name]) => name !== 'backend/node_modules/better-auth/dist/index.mjs'), /missing.*better-auth/i],
  ['retired SmartThings connector', files => [...files, ['backend/smartthings.js', 'retired module']], /unexpected service ZIP entry/i],
  ['wrong version', files => files.map(([name, data]) => [name, name.endsWith('accounts.html') ? data.replace(version, '0.1.18') : data]), /embedded release version/],
  ['wrong PE machine', files => files.map(([name, data]) => [name, name === 'runtime/node.exe' ? pe(0x14c) : data]), /AMD64/],
  ['missing PE signature', files => files.map(([name, data]) => [name, name === 'RoostService.exe' ? 'not a binary' : data]), /PE/],
  ['preview payload', files => [...files, ['Roost.exe', pe()]], /unexpected service ZIP entry/i],
  ['nested preview executable', files => [...files, ['backend/node_modules/example/Roost.exe', pe()]], /unexpected service ZIP entry/i],
  ['wrongly rooted ZIP', files => files.map(([name, data]) => [`service/${name}`, data]), /unexpected service ZIP entry/i],
  ...['../Roost.exe', '/Roost.exe', 'C:/Roost.exe', 'backend\\node_modules\\oops', 'backend/node_modules/con.txt', 'backend/node_modules/dir./file', 'backend/node_modules/file:stream', 'backend/node_modules/foo\nbar'].map(name =>
    [`unsafe path ${JSON.stringify(name)}`, files => [...files, [name, 'unexpected']], /unsafe ZIP path/i]),
  ['case aliases', files => [...files, ['backend/node_modules/Better-Auth/extra', 'unexpected']], /case collision/i],
  ['duplicate entry', files => [...files, files[0]], /duplicate ZIP entry/i],
  ['parent is a file', files => [...files, ['backend/node_modules/file', 'a'], ['backend/node_modules/file/child', 'b']], /path type collision/i],
  ['ZIP symlink', files => [...files, ['backend/node_modules/link', 'target', { mode: 0xa1ff }]], /ZIP entry type/i],
  ['different local path', files => [...files, ['backend/node_modules/file', 'a', { localName: '../unsafe' }]], /ZIP local header/i],
  ['ZIP record outside local data', files => [...files, ['backend/node_modules/file', 'a', { localOffset: 0xffffffff }]], /ZIP local record offset/i],
  ['wrong member CRC', files => [...files, ['backend/node_modules/file', 'a', { badCrc: true }]], /ZIP member size or CRC mismatch/i],
]) {
  test(`recorder rejects ${title}`, async t => {
    const { input } = await fixture(t, change(payload()));
    refused(run(recorder, input, version, sha, hosted), error);
    assert.deepEqual(await readdir(input), [download]);
  });
}

test('recording a real package matches the prepare hook without changing provenance', { skip: !process.env.ROOST_TEST_RELEASE_ARTIFACTS }, async t => {
  const { input, stage } = await fixture(t);
  await rm(input, { recursive: true });
  await cp(process.env.ROOST_TEST_RELEASE_ARTIFACTS, input, { recursive: true });
  const manifest = JSON.parse(await readFile(join(input, metadata), 'utf8'));
  await verifyBuild(input, manifest.version, manifest.sourceSha, { localCheck: manifest.lifecycle === local });
  const result = prepare(input, stage, { requestedVersion: manifest.version, source: manifest.sourceSha });
  if (manifest.lifecycle === local) refused(result, /lifecycle/);
  else {
    assert.equal(manifest.lifecycle, hosted);
    succeeded(result);
    assert.deepEqual(JSON.parse(result.stdout), {
      download: `Roost-${manifest.version}-win-x64-Service-Setup.exe`,
      checksum: `Roost-${manifest.version}-win-x64-Service-Setup.exe.sha256`,
    });
  }
});
