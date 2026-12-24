/**
 * Build the minified single-file bundles of Gai into dist/.
 *
 * Run with `pnpm run build`. Produces an ES module and a classic script, each with a source map,
 * and exits with a non-zero code if a check fails.
 *
 * @license BSD, see LICENSE.md.
 */

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const esbuild = require("esbuild");

/** Name of the global the classic script defines. */
const GLOBAL_NAME = "gai";

/** Entry point of the library. */
const ENTRY_POINT = "js/gai.js";

/** Directory in which the bundles are written. */
const OUT_DIR = "dist";

/** Directory which all bundled inputs must be in. */
const SOURCE_DIR = "js/";

/** Language level of the output. */
const TARGET = "es2022";

/** Largest size in bytes allowed for a bundle so that growth is noticed.
 *
 * Raised twice for the Component 20 helper-strategy layer: 100 to 101 KiB when the layer
 * landed, and 101 to 104 KiB when review moved the helper machinery into a formalized
 * automaton and HookEntry/HelperRunner classes. The layer is opt-in at runtime but must
 * ship in the single-file bundle. */
const MAX_BYTES = 104 * 1024;

/** Patterns which show that code meant for Node leaked into a bundle. */
const FORBIDDEN_PATTERNS = [
  /\brequire\(/,
  /\bprocess\./,
  /\bnode:/,
  /\bBuffer\b/,
  /\b__dirname\b/,
];

/** Bundles to build. */
const BUNDLES = [
  {format: "esm", outfile: path.join(OUT_DIR, "gai.min.js"), globalName: undefined},
  {format: "iife", outfile: path.join(OUT_DIR, "gai.iife.min.js"), globalName: GLOBAL_NAME},
];

/**
 * Build one bundle and check it.
 *
 * @param {{format: string, outfile: string, globalName: (string|undefined)}} bundle The bundle.
 * @return {Promise<Array<string>>} Problems found, empty if none.
 */
async function buildBundle(bundle) {
  const problems = [];

  const result = await esbuild.build({
    entryPoints: [ENTRY_POINT],
    bundle: true,
    minify: true,
    sourcemap: true,
    target: TARGET,
    format: bundle.format,
    globalName: bundle.globalName,
    legalComments: "eof",
    outfile: bundle.outfile,
    metafile: true,
    logLevel: "warning",
  });

  Object.keys(result.metafile.inputs).forEach((input) => {
    if (!input.startsWith(SOURCE_DIR)) {
      problems.push(`${bundle.outfile}: input outside ${SOURCE_DIR}: ${input}`);
    }
  });

  const code = fs.readFileSync(bundle.outfile, "utf8");
  FORBIDDEN_PATTERNS.forEach((pattern) => {
    if (pattern.test(code)) {
      problems.push(`${bundle.outfile}: found ${pattern}`);
    }
  });

  [bundle.outfile, bundle.outfile + ".map"].forEach((file) => {
    if (!fs.existsSync(file)) {
      problems.push(`${file}: missing`);
    }
  });

  const rawSize = Buffer.byteLength(code);
  const gzipSize = zlib.gzipSync(code).length;
  console.log(`${bundle.outfile}: ${rawSize} bytes (${gzipSize} gzip)`);
  if (rawSize > MAX_BYTES) {
    problems.push(`${bundle.outfile}: ${rawSize} bytes is over the budget of ${MAX_BYTES}`);
  }

  return problems;
}

/**
 * Build all bundles from the repository root and exit with a non-zero code on a problem.
 */
async function main() {
  process.chdir(path.join(__dirname, ".."));
  fs.rmSync(OUT_DIR, {recursive: true, force: true});

  const problems = [];
  for (const bundle of BUNDLES) {
    problems.push(...await buildBundle(bundle));
  }

  if (problems.length > 0) {
    problems.forEach((x) => console.error(x));
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
