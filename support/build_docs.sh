#!/usr/bin/env bash
# Builds the JSDoc API reference into _site-docs/jsdoc/.
# The quickstart is kept as plain markdown (quickstart.md) and linked from the
# site and the README. There is no HTML quickstart.
set -e

cd "$(dirname "$0")/.."

rm -rf _site-docs
mkdir -p _site-docs

pnpm exec jsdoc -c jsdoc.json

echo "JSDoc built in _site-docs/jsdoc/"
