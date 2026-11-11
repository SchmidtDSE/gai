# Development Guide for Gai
This guide is for contributors to Gai, a client-side JS harness for OpenAI API compatible endpoints. See also [CONTRIBUTING.md](CONTRIBUTING.md) and the design in [spec.md](spec.md).

<br>

## Project structure
```
gai/
  .github/       CI workflow (lint and browser tests)
  js/            Production ES modules
  test/          QUnit tests (test.html loads ES modules from js/), QUnit (downloaded, not committed)
  support/       install_deps.sh (downloads and verifies QUnit)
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

## Style
```bash
pnpm exec eslint --no-error-on-unmatched-pattern ./js/*.js
pnpm exec eslint ./test/*.js
pnpm exec eslint --no-error-on-unmatched-pattern --fix ./js/*.js ./test/*.js
```

The `--no-error-on-unmatched-pattern` flag is needed only while `js/` contains no `.js` files (eslint 8 otherwise errors on an unmatched glob). The test lint prints a harmless warning that the downloaded `test/qunit.min.js` is ignored.

Each file is an ES module with a header comment including `@license BSD, see LICENSE.md.`, and uses JSDoc. Style is 2-space indent, double quotes, 100 character lines, trailing commas.

<br>

## Workflow
Open an issue, make a branch, and run `pnpm exec grunt` and eslint before opening a pull request.

<br>

## Troubleshooting
**Grunt unable to load browser**: The test runner first tries with the Chrome sandbox and falls back to `--no-sandbox`. It looks for a browser using the `PUPPETEER_EXECUTABLE_PATH` environment variable, then `chromium`, `chromium-browser`, `google-chrome-stable`, and `google-chrome` on the path, and finally Puppeteer's bundled Chrome. Set `PUPPETEER_EXECUTABLE_PATH` if none is found.
