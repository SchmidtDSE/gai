#!/usr/bin/env bash
# Downloads third party test dependencies (not committed) and verifies their hashes.
# Hashes are recorded in support/dep_hashes.json.
set -e

cd "$(dirname "$0")/.."

[ ! -e test/qunit.css ] && wget https://cdnjs.cloudflare.com/ajax/libs/qunit/2.22.0/qunit.min.css -O test/qunit.css
[ ! -e test/qunit.min.js ] && wget https://cdnjs.cloudflare.com/ajax/libs/qunit/2.22.0/qunit.min.js -O test/qunit.min.js

sha256sum --check --quiet <<HASHES
f368b5ef8eba815465b3dab13eadc2aaf8b3e69aec6430bb83d2a18b6d507c02  test/qunit.css
7cfd8ad2c052b2d01cbe7be43210f0f1f5872b2a1223c99fc7b1cee63b024ff0  test/qunit.min.js
HASHES
