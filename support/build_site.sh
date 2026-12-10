#!/usr/bin/env bash
# Assemble the static site for GitHub Pages into _site/.
# Expects: pnpm run build (for dist/) and support/install_site_deps.sh (for landing/third_party/).
set -e

cd "$(dirname "$0")/.."

if [ ! -f dist/gai.min.js ] || [ ! -f dist/gai.iife.min.js ]; then
  echo "dist/ is missing the bundles. Run 'pnpm run build' first." >&2
  exit 1
fi
if [ ! -d landing/third_party ]; then
  echo "landing/third_party/ is missing. Run 'bash support/install_site_deps.sh' first." >&2
  exit 1
fi

rm -rf _site
mkdir -p _site

cp landing/landing.html _site/index.html
cp landing/landing.css _site/landing.css
cp landing/landing.js _site/landing.js
cp landing/demo.js _site/demo.js
cp landing/favicon.ico _site/favicon.ico
cp -r landing/third_party _site/third_party
cp dist/gai.min.js dist/gai.min.js.map dist/gai.iife.min.js dist/gai.iife.min.js.map _site/

# JSDoc API reference (built by support/build_docs.sh).
if [ -d _site-docs/jsdoc ]; then
  cp -r _site-docs/jsdoc _site/jsdoc
fi

echo "Site assembled in _site/"
