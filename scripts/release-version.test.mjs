import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { test } from 'node:test';

const script = new URL('./release-version.mjs', import.meta.url);
const scratch = resolve(process.env.ROOST_TEST_TMP ?? '.test-data');
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Roost fixture', '-c', 'user.email=fixture@roost.invalid', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('release versions use full reachable history and reject incomplete or mismatched checkouts', () => {
  mkdirSync(scratch, { recursive: true });
  const fixture = mkdtempSync(join(scratch, 'release-version-'));
  try {
    const repo = join(fixture, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-b', 'main');
    let sequence = 0;
    const commit = () => git(repo, 'commit', '--allow-empty', '-m', `Version fixture ${++sequence}`);
    for (let i = 0; i < 7; i++) commit();
    git(repo, 'switch', '-c', 'side');
    commit();
    git(repo, 'switch', 'main');
    commit();
    git(repo, 'merge', '--no-ff', 'side', '-m', 'Merge fixture');
    const head = git(repo, 'rev-parse', 'HEAD');
    const run = (cwd, expected = head) => {
      mkdirSync(join(cwd, 'scripts'));
      const path = join(cwd, 'scripts', 'release-version.mjs');
      cpSync(script, path);
      return spawnSync(process.execPath, [path, expected], { cwd, encoding: 'utf8' });
    };
    const full = run(repo);
    assert.equal(full.status, 0, full.stderr);
    assert.equal(full.stdout.trim(), '0.1.10');
    const shallow = join(fixture, 'shallow');
    git(fixture, 'clone', '--no-local', '--depth=1', './repo', 'shallow');
    assert.match(run(shallow).stderr, /full Git history/);
    const nested = join(repo, 'export');
    mkdirSync(nested);
    assert.match(run(nested).stderr, /repository root/);
    const mismatch = spawnSync(process.execPath, [join(repo, 'scripts', 'release-version.mjs'), 'not-head'], { cwd: repo, encoding: 'utf8' });
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stderr, /expected source commit/);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
