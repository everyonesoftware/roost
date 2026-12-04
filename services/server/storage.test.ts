import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { prepareDatabase } from './storage.js';

function fixture(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'roost-storage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const supported = process.platform === 'win32' || process.platform === 'linux';

test('provisions only the final private directory and a regular database file', { skip: !supported }, (t) => {
  const root = fixture(t);
  const dir = join(root, "private ' $ [é]");
  const db = join(dir, 'roost.sqlite');
  assert.equal(prepareDatabase(db), db);
  assert.ok(statSync(db).isFile());
  assert.deepEqual(readdirSync(dir), ['roost.sqlite']);
  assert.equal(prepareDatabase(db), db);
});

test('rejects ambiguous names before creating any directory', { skip: !supported }, (t) => {
  const root = fixture(t);
  const tail = ['roost.sqlite?', 'roost.sqlite\0ignored'];
  if (process.platform === 'win32') tail.push('roost.sqlite:secret', 'NUL.txt', 'COM¹.log', 'alias.', 'alias ');
  for (const name of tail) {
    const dir = join(root, 'would-create');
    assert.throws(() => prepareDatabase(join(dir, name)), /database path/i);
    assert.equal(existsSync(dir), false);
  }
});

test('does not create missing ancestors', { skip: !supported }, (t) => {
  const root = fixture(t);
  const parent = join(root, 'missing');
  assert.throws(() => prepareDatabase(join(parent, 'private', 'roost.sqlite')));
  assert.equal(existsSync(parent), false);
});

test('rejects UNC, device namespaces and drive-relative paths before opening them', { skip: process.platform !== 'win32' }, () => {
  for (const path of [String.raw`\\server\share\roost.sqlite`, String.raw`\\.\C:\private\roost.sqlite`,
    String.raw`\\?\C:\private\roost.sqlite`, 'C:private/roost.sqlite', '/private/roost.sqlite']) {
    assert.throws(() => prepareDatabase(path), /database path/i);
  }
});

test('rejects SQLite URI and memory names', { skip: !supported }, () => {
  for (const path of ['file:private/roost.sqlite', ':memory:', '']) {
    assert.throws(() => prepareDatabase(path), /database path/i);
  }
});

test('reopens SQLite files with live WAL and shared memory sidecars', { skip: !supported }, (t) => {
  const path = join(fixture(t), 'private', 'db.sqlite');
  const db = new DatabaseSync(prepareDatabase(relative(process.cwd(), path)));
  try {
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE check_data (value INTEGER); INSERT INTO check_data VALUES (1)');
    assert.ok(existsSync(path + '-wal'));
    assert.ok(existsSync(path + '-shm'));
    assert.equal(prepareDatabase(path), path);
    assert.equal(db.prepare('SELECT value FROM check_data').get()?.value, 1);
  } finally {
    db.close();
  }
});

test('rejects a linked database directory or ancestor', { skip: !supported }, (t) => {
  const root = fixture(t);
  const dir = join(root, 'target');
  mkdirSync(dir, { mode: 0o700 });
  const alias = join(root, 'alias');
  symlinkSync(dir, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => prepareDatabase(join(alias, 'db.sqlite')), /link|reparse/i);
  assert.throws(() => prepareDatabase(join(alias, 'private', 'db.sqlite')), /link|reparse/i);
  assert.deepEqual(readdirSync(dir), []);
});

test('rejects hard links occupying the database or any SQLite sidecar', { skip: !supported }, (t) => {
  const path = prepareDatabase(join(fixture(t), 'private', 'db.sqlite'));
  const target = join(dirname(path), 'target');
  writeFileSync(target, 'not SQLite', { mode: 0o600 });
  rmSync(path);
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const linked = path + suffix;
    linkSync(target, linked);
    assert.throws(() => prepareDatabase(path), /links/i);
    rmSync(linked);
    assert.equal(existsSync(path), false);
  }
});

test('rejects a non-regular sidecar', { skip: !supported }, (t) => {
  const path = prepareDatabase(join(fixture(t), 'private', 'db.sqlite'));
  mkdirSync(path + '-journal', { mode: 0o700 });
  assert.throws(() => prepareDatabase(path), /regular/i);
});

test('Linux requires private modes on the directory and all database files', { skip: process.platform !== 'linux' }, (t) => {
  const path = prepareDatabase(join(fixture(t), 'private', 'db.sqlite'));
  const dir = dirname(path);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  chmodSync(dir, 0o750);
  assert.throws(() => prepareDatabase(path), /private/i);
  chmodSync(dir, 0o700);
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const file = path + suffix;
    writeFileSync(file, '', { mode: 0o600 });
    chmodSync(file, 0o604);
    assert.throws(() => prepareDatabase(path), /private/i);
    chmodSync(file, 0o600);
  }
  assert.equal(prepareDatabase(path), path);
});

test('Linux refuses a dangling SQLite sidecar symlink', { skip: process.platform !== 'linux' }, (t) => {
  const path = prepareDatabase(join(fixture(t), 'private', 'db.sqlite'));
  symlinkSync(join(dirname(path), 'missing'), path + '-wal');
  assert.throws(() => prepareDatabase(path), /links/i);
});

test('Linux refuses storage on an unsupported filesystem before creating the directory', { skip: process.platform !== 'linux' }, () => {
  assert.throws(() => prepareDatabase(`/proc/${process.pid}/not-created/db.sqlite`), /not on a supported local filesystem/i);
});

test('unsupported systems fail closed', { skip: supported }, (t) => {
  const root = fixture(t);
  assert.throws(() => prepareDatabase(join(root, 'private', 'db.sqlite')), /only on Windows and Linux/i);
  assert.deepEqual(readdirSync(root), []);
});

function icacls(path: string, ...args: string[]): void {
  execFileSync(join(process.env.SystemRoot!, 'System32', 'icacls.exe'), [path, ...args], { windowsHide: true });
}

test('Windows does not inherit the parent ACL and refuses a shared database directory', { skip: process.platform !== 'win32' }, (t) => {
  const root = fixture(t);
  icacls(root, '/grant', '*S-1-1-0:(OI)(CI)(RX)');
  const shared = join(root, 'shared');
  mkdirSync(shared);
  assert.throws(() => prepareDatabase(join(shared, 'db.sqlite')), /owner or DACL|access rules/i);
  assert.equal(existsSync(join(shared, 'db.sqlite')), false);
  const path = prepareDatabase(join(root, 'private', 'db.sqlite'));
  assert.equal(prepareDatabase(path), path);
});

test('Windows rejects broader ACLs on the database and each SQLite sidecar', { skip: process.platform !== 'win32' }, (t) => {
  const path = prepareDatabase(join(fixture(t), 'private', 'db.sqlite'));
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const file = path + suffix;
    writeFileSync(file, '');
    icacls(file, '/grant', '*S-1-1-0:(R)');
    assert.throws(() => prepareDatabase(path), /access must be restricted/i);
    icacls(file, '/remove:g', '*S-1-1-0');
  }
  assert.equal(prepareDatabase(path), path);
});
