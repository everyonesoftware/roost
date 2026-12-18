#!/usr/bin/env bash
set -euo pipefail

node --test scripts/release-version.test.mjs
node --check native/windows/build.mjs
node --check native/windows/prepare-release.mjs
