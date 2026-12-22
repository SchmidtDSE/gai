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
 - `dist/gai.iife.min.js`: classic script for `<script src>`, including pages opened from `file://`, which defines the global `gai` (like `gai.ModelBuilder`).

Each has a source map. The build fails if an input is outside `js/`, Node-only code leaked in, or a file is over its size budget.

```bash
pnpm run build
pnpm exec grunt test-bundle
```

`grunt test-bundle` runs smoke tests with mocked transports against both built files (`test/test_bundle.html`) and needs the QUnit files from `support/install_deps.sh`. It is separate from the default `pnpm exec grunt`, which does not need a build.

<br>

## Landing page
The repository has a landing page (`landing/landing.html`, with its stylesheet in `landing/landing.css`, the classic script in `landing/landing.js` and the demos in `landing/demo.js`) deployed to GitHub Pages from the `main` branch by `.github/workflows/pages.yaml`. To preview it locally:

```bash
pnpm run build                       # the page imports the real dist/gai.min.js
bash ./support/install_site_deps.sh  # fonts, Prism and kalk (hash-checked, git-ignored)
bash ./support/build_site.sh         # assemble _site/
python3 -m http.server -d _site 8000 # or any static server
```

`landing/third_party/` is git-ignored and hash-checked in `support/install_site_deps.sh` (hashes also in `support/dep_hashes.json`). Licenses for the third-party assets are downloaded into `landing/third_party/licenses/` and ship with the site. The demos on the page call whatever OpenAI-compatible endpoint you configure in the page; nothing is sent anywhere else.

<br>

## Documentation
The [quickstart](https://github.com/SchmidtDSE/gai/blob/main/quickstart.md) is kept as plain markdown (`quickstart.md`) and linked from the site and the README; it is not built into HTML. [JSDoc](https://jsdoc.app/) comments in `js/` are the source for the API reference, built by:

```bash
bash ./support/build_docs.sh
```

This writes `_site-docs/jsdoc/` (JSDoc, configured in `jsdoc.json`). `bash ./support/build_site.sh` copies it into `_site/`. The GitHub Pages workflow builds the JSDoc as an artifact and deploys it alongside the bundles and the landing page. `jsdoc` is a dev dependency.

<br>

## Style
```bash
pnpm exec eslint ./js/*.js
pnpm exec eslint ./test/*.js
pnpm exec eslint --fix ./js/*.js ./test/*.js
```

The test lint prints a harmless warning that the downloaded `test/qunit.min.js` is ignored.

Each file is an ES module with a header comment including `@license BSD, see LICENSE.md.`, and uses JSDoc. Style is 2-space indent, double quotes, 100 character lines, trailing commas.

Prefer [`Optional`](https://schmidtdse.github.io/gai/jsdoc/Optional.html) (from `js/support.js`) over nullable values for anything that can be unset: getters return `Optional`, builders store `Optional`s and `clear*` methods set an empty one. Construct optionals with `makeOptionalOf(value)` (throws on null/undefined) and `makeEmpty()`; check `getIsPresent()`, unwrap with `getValue()`, or use `getValueOrDefault(defaultValue)` / `getValueOrDo(callback)` for fallbacks. Users of Gai should only meet `Optional` when reading a value from a getter: public setters, constructors and callbacks take plain values and wrap them. Internal methods pass `Optional`s through rather than unwrapping them with `getValueOrDefault(null)` or `getValueOrDefault(undefined)`; use `getIsPresent()`, `doIfPresent(callback)`, `doIfAbsent(callback)` or `doIf(ifPresent, ifAbsent)` instead. Note `doIf` returns the result of the chosen callback. Internal setters reject null and undefined with `assertGiven` and offer `setNo*` methods for absence. Null is still fine for raw JSON, wire formats and sentinel arguments.

<br>

## Workflow
Open an issue, make a branch, and run `pnpm exec grunt`, eslint, and (if you changed `js/`) the bundle build and test before opening a pull request.

<br>

## Troubleshooting
**Grunt unable to load browser**: The test runner first tries with the Chrome sandbox and falls back to `--no-sandbox`. It looks for a browser using the `PUPPETEER_EXECUTABLE_PATH` environment variable, then `chromium`, `chromium-browser`, `google-chrome-stable`, and `google-chrome` on the path, and finally Puppeteer's bundled Chrome. Set `PUPPETEER_EXECUTABLE_PATH` if none is found.
