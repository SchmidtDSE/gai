# Development Guide for Gai
This guide is for contributors to Gai, a client-side JS harness for OpenAI API compatible endpoints. See also [CONTRIBUTING.md](CONTRIBUTING.md) and the design in [spec.md](spec.md).

<br>

## Project structure
```
gai/
  .github/       CI workflow (lint, browser tests and bundle build)
  js/            Production ES modules
  dist/          Built single-file bundles (git-ignored, see below)
  test/          QUnit tests (test.html loads ES modules from js/), QUnit (downloaded, not committed)
  support/       install_deps.sh (downloads and verifies QUnit), build_bundle.js (esbuild bundles)
  gruntfile.js   Test runner configuration
  package.json
  spec.md        Design specification
```

<br>

## Setup
You will need:

 - Node.js (current LTS or newer)
 - pnpm 10.20.0 (`npm install -g pnpm@10.20.0` or via corepack). Please use pnpm, not npm.
 - Chrome or Chromium for the test runner.

Then install dependencies:

```bash
pnpm install
```

<br>

## Testing
Tests use QUnit, downloaded from cdnjs and hash-checked by `support/install_deps.sh` (the files are git-ignored and never loaded from a CDN at runtime), run through Grunt and Puppeteer:

```bash
bash ./support/install_deps.sh
pnpm exec grunt
```

To add tests, create `test/test_x.js` exporting `buildXTests()`, add it to the import map and the module script in `test/test.html`.

<br>

## Building the bundle
The source stays plain ES modules which can be imported directly. For a single minified file, esbuild (a pinned dev-only dependency, never needed by users) builds two bundles from `js/gai.js` into `dist/`, which is git-ignored:

 - `dist/gai.min.js`: ES module for `<script type="module">` and `import`.
 - `dist/gai.iife.min.js`: classic script for `<script src>`, including pages opened from `file://`, which defines the global `Gai` (like `Gai.ModelBuilder`).

Each has a source map. The build fails if an input is outside `js/`, Node-only code leaked in, or a file is over its size budget.

```bash
pnpm run build
pnpm exec grunt test-bundle
```

`grunt test-bundle` runs smoke tests with mocked transports against both built files (`test/test_bundle.html`) and needs the QUnit files from `support/install_deps.sh`. It is separate from the default `pnpm exec grunt`, which does not need a build.

<br>

## Style
```bash
pnpm exec eslint ./js/*.js
pnpm exec eslint ./test/*.js
pnpm exec eslint --fix ./js/*.js ./test/*.js
```

The test lint prints a harmless warning that the downloaded `test/qunit.min.js` is ignored.

Each file is an ES module with a header comment including `@license BSD, see LICENSE.md.`, and uses JSDoc. Style is 2-space indent, double quotes, 100 character lines, trailing commas.

<br>

## Workflow
Open an issue, make a branch, and run `pnpm exec grunt`, eslint, and (if you changed `js/`) the bundle build and test before opening a pull request.

<br>

## Troubleshooting
**Grunt unable to load browser**: The test runner first tries with the Chrome sandbox and falls back to `--no-sandbox`. It looks for a browser using the `PUPPETEER_EXECUTABLE_PATH` environment variable, then `chromium`, `chromium-browser`, `google-chrome-stable`, and `google-chrome` on the path, and finally Puppeteer's bundled Chrome. Set `PUPPETEER_EXECUTABLE_PATH` if none is found.
