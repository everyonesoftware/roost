import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { exactDirectory, hostedLifecycle, manifestName } from './release-assets.mjs';

const source = process.env.ROOST_TEST_RELEASE_ARTIFACTS;
const scratch = process.env.ROOST_TEST_RELEASE_TMP;
const hook = fileURLToPath(new URL('./prepare-release.mjs', import.meta.url));

test('shared publisher accepts only exact validated Windows installer assets', { skip: !source || !scratch }, async () => {
  const directory = await mkdtemp(join(scratch, 'roost-prepare-test-'));
  try {
    const input = join(directory, 'input');
    const stage = join(directory, 'stage');
    await cp(source, input, { recursive: true });
    const metadata = join(input, manifestName);
    const local = JSON.parse(await readFile(metadata, 'utf8'));
    const { version, sourceSha } = local;
    const prepare = ({ sha = sourceSha, tag = `v${version}`, requestedVersion = version } = {}) =>
      spawnSync(process.execPath, [hook, input, stage, requestedVersion, sha, tag], { encoding: 'utf8' });
    function refused(result, message) {
      assert.notEqual(result.status, 0);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, message);
    }
    if (local.lifecycle === 'local-pack-only') refused(prepare(), /lifecycle/);
    // Only in this disposable fixture, exercise publisher mechanics separately from hosted lifecycle.
    await writeFile(metadata, JSON.stringify({ ...local, lifecycle: hostedLifecycle }));
    refused(prepare({ sha: '0'.repeat(40) }), /identity/);
    refused(prepare({ tag: `v${version}-wrong` }), /release tag/);
    refused(prepare({ requestedVersion: '0.1.65534', tag: 'v0.1.65534' }), /inventory/);
    const setup = `Roost-${version}-win-x64-Setup.exe`;
    const checksum = `${setup}.sha256`;
    const setupPath = join(input, setup);
    await rename(setupPath, join(input, 'Roost.exe'));
    refused(prepare(), /inventory/);
    await rename(join(input, 'Roost.exe'), setupPath);
    const changed = await readFile(setupPath);
    changed[changed.length - 1] ^= 1;
    await writeFile(setupPath, changed);
    refused(prepare(), /embeds different package bytes/);
    await cp(join(source, setup), setupPath);
    const feed = join(input, 'releases.win-x64.json');
    for (const algorithm of ['SHA1', 'SHA256']) {
      const parsed = JSON.parse(await readFile(join(source, 'releases.win-x64.json'), 'utf8'));
      parsed.Assets[0][algorithm] = '0'.repeat(parsed.Assets[0][algorithm].length);
      await writeFile(feed, JSON.stringify(parsed));
      refused(prepare(), /Invalid Velopack JSON feed/);
    }
    await cp(join(source, 'releases.win-x64.json'), feed);
    await writeFile(join(input, checksum), '0'.repeat(64) + `  ${setup}\n`);
    refused(prepare(), /Invalid installer checksum/);
    await cp(join(source, checksum), join(input, checksum));
    await mkdir(stage);
    await exactDirectory(stage, []);
    const result = prepare();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), JSON.stringify({ download: setup, checksum }));
    await exactDirectory(stage, [...Object.keys(local.assets), manifestName]);
    for (const file of Object.keys(local.assets)) assert.deepEqual(await readFile(join(stage, file)), await readFile(join(source, file)));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
