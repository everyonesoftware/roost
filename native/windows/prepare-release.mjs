import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { exactDirectory, verifyBuild } from './service-release.mjs';

const [input, stage, version, sha, tag] = process.argv.slice(2);
assert.equal(process.argv.length, 7, 'Expected input directory, stage directory, version, source SHA and tag');
assert.equal(tag, `v${version}`, 'Invalid Windows release tag');
assert.notEqual(resolve(input), resolve(stage), 'Input and stage must be separate');
const { download, checksum, assets } = await verifyBuild(input, version, sha);
await mkdir(stage, { recursive: true });
await exactDirectory(stage, []);
for (const file of assets) await copyFile(join(input, file), join(stage, file), constants.COPYFILE_EXCL);
await verifyBuild(stage, version, sha);
console.log(JSON.stringify({ download, checksum }));
