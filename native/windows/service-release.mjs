import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';

export const manifestName = 'build.windows.json';
export const hostedLifecycle = 'github-hosted-windows-service-setup-exe-install-use-uninstall';
const localLifecycle = 'local-pack-only';
const maxFile = 256 * 1024 * 1024;
const maxUncompressed = 4 * maxFile;
const maxStub = 16 * 1024 * 1024;
const setupMagic = Buffer.from('ROOSTSERVICEZIP1', 'ascii');
const footerSize = 8 + setupMagic.length;
const required = new Set([
  'RoostService.exe', 'RoostTray.exe', 'SERVICE.md', 'service-install.ps1',
  'runtime/node.exe', 'runtime/LICENSE',
  'backend/schedule-home.js', 'backend/schedule-solar.js',
  'backend/state-automation-home.js', 'backend/state-automation-rules.js',
  'backend/service.mjs', 'backend/package.json', 'backend/package-lock.json',
  'backend/main.js', 'backend/automation-home.js', 'backend/daikin-home.js', 'backend/daikin.js', 'backend/home.js', 'backend/http.js', 'backend/kasa-home.js', 'backend/kasa.js',
  'backend/local-auth.js', 'backend/mysa.js', 'backend/mysa-home.js', 'backend/operational-logs.js', 'backend/origins.js', 'backend/petsafe-zigbee.js', 'backend/port.js', 'backend/storage.js', 'backend/zigbee.js', 'backend/zigbee-herdsman.js',
  'backend/web/accounts.html', 'backend/web/accounts.js', 'backend/web/accounts.css',
  'backend/node_modules/better-auth/package.json', 'backend/node_modules/better-auth/dist/index.mjs',
]);
const serviceDirectories = new Set(['backend', 'backend/web', 'backend/node_modules', 'runtime']);

function checkVersion(version) {
  assert.ok(/^0\.1\.[1-9][0-9]{0,4}$/.test(version) && Number(version.slice(4)) <= 65534, 'Invalid Windows release version');
}

function filenames(version, sha) {
  checkVersion(version);
  assert.ok(/^[0-9a-f]{40}$/.test(sha), 'Invalid source SHA');
  const download = `Roost-${version}-win-x64-Service-Setup.exe`;
  return { download, checksum: `${download}.sha256` };
}

export async function exactDirectory(directory, expected) {
  assert.ok((await lstat(directory)).isDirectory(), 'Release directory must be a real directory');
  const entries = await readdir(directory, { withFileTypes: true });
  assert.deepEqual(entries.map(entry => entry.name).sort(), [...expected].sort(), 'Unexpected release inventory');
  for (const entry of entries) {
    const stat = await lstat(join(directory, entry.name));
    assert.ok(stat.isFile() && stat.nlink === 1, `Not an independent regular release file: ${entry.name}`);
  }
}

function checkExecutable(bytes, name) {
  const pe = bytes.length >= 64 ? bytes.readUInt32LE(60) : 0;
  assert.ok(pe >= 64 && pe + 24 <= bytes.length && bytes.readUInt16LE(0) === 0x5a4d &&
    bytes.readUInt32LE(pe) === 0x4550, `${name}: invalid PE header`);
  assert.equal(bytes.readUInt16LE(pe + 4), 0x8664, `${name}: expected AMD64 PE machine`);
  const optional = bytes.readUInt16LE(pe + 20);
  const sections = bytes.readUInt16LE(pe + 6);
  assert.ok(optional >= 112 && sections > 0 && pe + 24 + optional + sections * 40 <= bytes.length &&
    bytes.readUInt16LE(pe + 24) === 0x20b && (bytes.readUInt16LE(pe + 22) & 0x2002) === 2,
    `${name}: invalid PE32+ executable`);
  return { pe, table: pe + 24 + optional, sections };
}

function checkPath(bytes, paths, entries) {
  const name = bytes.toString('latin1');
  const directory = name.endsWith('/');
  const parts = (directory ? name.slice(0, -1) : name).split('/');
  assert.ok(parts.every(part => part.length > 0 && part.length <= 255 &&
    /^[\x20-\x7e]+$/.test(part) && !/[<>:"\\|?*]|[. ]$/.test(part) &&
    !/^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9]|lpt[0-9]) *(?:\.|$)/i.test(part) &&
    !/~[0-9]+(?:\.|$)/.test(part)), `Unsafe ZIP path: ${JSON.stringify(name)}`);
  assert.ok(!entries.has(name), `Duplicate ZIP entry: ${name}`);
  entries.add(name);
  for (let index = 1; index <= parts.length; index++) {
    const path = parts.slice(0, index).join('/');
    const key = path.toLowerCase();
    const isDirectory = index < parts.length || directory;
    const previous = paths.get(key);
    if (previous) {
      assert.equal(path, previous.path, `ZIP case collision: ${path}`);
      assert.equal(isDirectory, previous.isDirectory, `ZIP path type collision: ${path}`);
    } else paths.set(key, { path, isDirectory });
  }
  const path = parts.join('/');
  const dependency = path.startsWith('backend/node_modules/') &&
    !parts.some(part => /(?:\.(?:exe|dll|msi|nupkg|lnk)|^releases(?:\.win-x64\.json|-win-x64))$/i.test(part));
  assert.ok(dependency || (directory ? serviceDirectories.has(path) : required.has(path)), `Unexpected service ZIP entry: ${name}`);
  return { name, directory };
}

function checkExtra(bytes) {
  // Allow ordinary timestamp/ownership metadata, not ZIP64, alternate path or link fields.
  for (let offset = 0; offset < bytes.length;) {
    assert.ok(offset + 4 <= bytes.length && [0x000a, 0x5455, 0x7875].includes(bytes.readUInt16LE(offset)), 'Unsupported ZIP extra field');
    offset += 4 + bytes.readUInt16LE(offset + 2);
    assert.ok(offset <= bytes.length, 'Invalid ZIP extra field length');
  }
}

function readMember(zip, entry, limit) {
  const { nameBytes, flags, method, crc, size, packed, offset } = entry;
  assert.ok(offset + 30 <= limit && zip.readUInt32LE(offset) === 0x04034b50, 'Invalid ZIP local header');
  const namesEnd = offset + 30 + zip.readUInt16LE(offset + 26);
  const packedStart = namesEnd + zip.readUInt16LE(offset + 28);
  const packedEnd = packedStart + packed;
  assert.ok(packedEnd <= limit && zip.readUInt16LE(offset + 6) === flags && zip.readUInt16LE(offset + 8) === method &&
    zip.subarray(offset + 30, namesEnd).equals(nameBytes), 'ZIP local header differs from central directory');
  checkExtra(zip.subarray(namesEnd, packedStart));
  const local = [zip.readUInt32LE(offset + 14), zip.readUInt32LE(offset + 18), zip.readUInt32LE(offset + 22)];
  const expected = [crc, packed, size];
  if (flags & 8) {
    assert.ok(local.every((value, index) => value === 0 || value === expected[index]), 'Inconsistent ZIP local header sizes');
    // Accept only the exact 12-byte descriptor or its 16-byte signed form.
    const signed = limit - packedEnd === 16 && zip.readUInt32LE(packedEnd) === 0x08074b50;
    const descriptor = packedEnd + (signed ? 4 : 0);
    assert.ok(descriptor + 12 === limit && expected.every((value, index) => value === zip.readUInt32LE(descriptor + index * 4)),
      'Invalid ZIP data descriptor');
  } else {
    assert.deepEqual(local, expected, 'Inconsistent ZIP local header sizes');
    assert.equal(packedEnd, limit, 'Unexpected bytes between ZIP records');
  }
  const compressed = zip.subarray(packedStart, packedEnd);
  let contents = compressed;
  if (method === 8) {
    const { buffer, engine } = inflateRawSync(compressed, { maxOutputLength: Math.max(1, size), info: true });
    assert.equal(engine.bytesWritten, packed, 'Unexpected bytes after ZIP deflate stream');
    contents = buffer;
  }
  assert.ok(contents.length === size && crc32(contents) === crc, 'ZIP member size or CRC mismatch');
  return contents;
}

function inspectZip(zip, version) {
  // Only ordinary, single-disk ZIPs with contiguous local and central records are produced.
  const end = zip.length - 22;
  assert.ok(end >= 0 && zip.readUInt32LE(end) === 0x06054b50 && zip.readUInt32LE(end + 4) === 0 &&
    zip.readUInt16LE(end + 20) === 0, 'Invalid service ZIP end record');
  const count = zip.readUInt16LE(end + 10);
  const start = zip.readUInt32LE(end + 16);
  assert.ok(count > 0 && count < 65535 && zip.readUInt16LE(end + 8) === count &&
    start + zip.readUInt32LE(end + 12) === end, 'Invalid ZIP central directory');
  const paths = new Map(), entries = new Set(), members = [], found = new Set();
  let cursor = start, uncompressed = 0;
  for (let index = 0; index < count; index++) {
    assert.ok(cursor + 46 <= end && zip.readUInt32LE(cursor) === 0x02014b50, 'Invalid ZIP central record');
    const flags = zip.readUInt16LE(cursor + 8), method = zip.readUInt16LE(cursor + 10);
    const crc = zip.readUInt32LE(cursor + 16), packed = zip.readUInt32LE(cursor + 20), size = zip.readUInt32LE(cursor + 24);
    const namesEnd = cursor + 46 + zip.readUInt16LE(cursor + 28);
    const extrasEnd = namesEnd + zip.readUInt16LE(cursor + 30);
    const next = extrasEnd + zip.readUInt16LE(cursor + 32);
    assert.ok(next <= end && zip.readUInt16LE(cursor + 34) === 0 && (method === 0 || method === 8) &&
      (flags & ~(method === 8 ? 0x80e : 0x808)) === 0, 'Unsupported ZIP central record');
    uncompressed += size;
    assert.ok(size <= maxFile && uncompressed <= maxUncompressed, 'Service ZIP exceeds its expansion limit');
    const nameBytes = zip.subarray(cursor + 46, namesEnd);
    const { name, directory } = checkPath(nameBytes, paths, entries);
    const attributes = zip.readUInt32LE(cursor + 38);
    const type = attributes >>> 28;
    assert.ok((type === 0 || type === (directory ? 4 : 8)) && !(attributes & 0x400) &&
      (directory || !(attributes & 0x10)), `Invalid ZIP entry type: ${name}`);
    assert.ok(!directory || size === 0, `Invalid ZIP directory contents: ${name}`);
    checkExtra(zip.subarray(namesEnd, extrasEnd));
    const offset = zip.readUInt32LE(cursor + 42);
    assert.ok(offset + 30 <= start, 'Invalid ZIP local record offset');
    members.push({ name, nameBytes, flags, method, crc, packed, size, offset });
    if (required.has(name)) found.add(name);
    cursor = next;
  }
  assert.equal(cursor, end, 'Unexpected ZIP central directory contents');
  for (const name of required) assert.ok(found.has(name), `Missing required service ZIP entry: ${name}`);
  members.sort((a, b) => a.offset - b.offset);
  assert.equal(members[0].offset, 0, 'Unexpected prefix before ZIP local records');
  for (const [index, entry] of members.entries()) {
    const bytes = readMember(zip, entry, members[index + 1]?.offset ?? start);
    if (required.has(entry.name)) assert.ok(bytes.length > 0, `Empty required service ZIP entry: ${entry.name}`);
    if (entry.name === 'RoostService.exe' || entry.name === 'runtime/node.exe' || entry.name === 'RoostTray.exe') {
      const { pe } = checkExecutable(bytes, entry.name);
      if (entry.name === 'RoostTray.exe') assert.equal(bytes.readUInt16LE(pe + 24 + 68), 2, 'RoostTray.exe must be a Windows GUI executable');
    }
    if (entry.name === 'backend/web/accounts.html') {
      const versions = [...bytes.toString().matchAll(/<meta name="roost-version" content="([^"<>]*)">/g)].map(match => match[1]);
      assert.deepEqual(versions, [version], 'Incorrect embedded release version in service dashboard');
    }
  }
}

const fingerprint = bytes => ({ size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });

async function readSetup(path, version) {
  const stat = await lstat(path);
  assert.ok(stat.isFile() && stat.nlink === 1, 'Setup must be an independent regular release file');
  assert.ok(stat.size <= maxStub + maxFile + footerSize, 'Service Setup EXE exceeds its size limit');
  const executable = await readFile(path);
  const footer = executable.length - footerSize;
  assert.ok(footer >= 0 && executable.subarray(footer + 8).equals(setupMagic), 'Invalid Service Setup footer');
  const length = executable.readBigUInt64LE(footer);
  assert.ok(length >= 22n && length <= BigInt(maxFile) && length < BigInt(footer), 'Invalid embedded ZIP length');
  const stubLength = footer - Number(length);
  assert.ok(stubLength <= maxStub, 'Service Setup stub exceeds its size limit');
  const stub = executable.subarray(0, stubLength);
  const { pe, table, sections } = checkExecutable(stub, 'Service Setup stub');
  const headers = stub.readUInt32LE(pe + 24 + 60);
  assert.ok(headers >= table + sections * 40 && headers <= stub.length, 'Service Setup: invalid PE headers size');
  let hasRawSection = false;
  for (let i = 0; i < sections; i++) {
    const section = table + i * 40;
    const size = stub.readUInt32LE(section + 16);
    const offset = stub.readUInt32LE(section + 20);
    if (size) {
      assert.ok(offset >= headers && offset + size <= stub.length, 'Service Setup: invalid PE section bounds');
      hasRawSection = true;
    }
  }
  assert.ok(hasRawSection, 'Service Setup: no file-backed PE section');
  const archive = executable.subarray(stubLength, footer);
  inspectZip(archive, version);
  return { executable, archive };
}

async function expectedMetadata(directory, version, sourceSha, lifecycle) {
  const { download, checksum } = filenames(version, sourceSha);
  const { executable } = await readSetup(join(directory, download), version);
  const setup = fingerprint(executable);
  const sidecar = Buffer.from(`${setup.sha256}  ${download}\n`);
  return { sidecar, manifest: { schema: 1, version, sourceSha, lifecycle, assets: { [download]: setup, [checksum]: fingerprint(sidecar) } } };
}

export async function verifyBuild(directory, version, sha, { localCheck = false } = {}) {
  const { download, checksum } = filenames(version, sha);
  const assets = [download, checksum, manifestName];
  await exactDirectory(directory, assets);
  const lifecycle = localCheck ? localLifecycle : hostedLifecycle;
  const manifestPath = join(directory, manifestName), checksumPath = join(directory, checksum);
  assert.ok((await lstat(manifestPath)).size <= 16 * 1024, 'Windows manifest is too large');
  const actual = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.ok(actual?.version === version && actual.sourceSha === sha, 'Windows manifest identity mismatch');
  assert.equal(actual.lifecycle, lifecycle, 'Windows manifest lifecycle mismatch');
  const { sidecar, manifest } = await expectedMetadata(directory, version, sha, lifecycle);
  assert.ok((await lstat(checksumPath)).size === sidecar.length && (await readFile(checksumPath)).equals(sidecar), 'Invalid Service Setup EXE checksum');
  assert.deepEqual(actual, manifest, 'Windows manifest byte inventory mismatch');
  return { download, checksum, assets };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  assert.equal(process.argv.length, 6, 'Expected candidate directory, version, source SHA and lifecycle, or --extract-embedded-zip, EXE, version and ZIP destination');
  if (process.argv[2] === '--extract-embedded-zip') {
    const [, path, version, destination] = process.argv.slice(2);
    checkVersion(version);
    const { archive } = await readSetup(path, version);
    await writeFile(destination, archive, { flag: 'wx' });
  } else {
    const [directory, version, sha, lifecycle] = process.argv.slice(2);
    assert.ok([hostedLifecycle, localLifecycle].includes(lifecycle), 'Invalid service release lifecycle');
    const { download, checksum } = filenames(version, sha);
    await exactDirectory(directory, [download]);
    const { sidecar, manifest } = await expectedMetadata(directory, version, sha, lifecycle);
    await writeFile(join(directory, checksum), sidecar, { flag: 'wx' });
    await writeFile(join(directory, manifestName), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
    await verifyBuild(directory, version, sha, { localCheck: lifecycle === localLifecycle });
  }
}
