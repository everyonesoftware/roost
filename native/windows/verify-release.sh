#!/usr/bin/env bash
set -euo pipefail

node --test scripts/release-version.test.mjs native/windows/prepare-release.test.mjs
node --check native/windows/build-service.mjs
node --check native/windows/service-release.mjs
node --check native/windows/prepare-release.mjs
