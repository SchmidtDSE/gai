# Gai
A tiny client-side JS harness for OpenAI API compatible endpoints, usable fully in the browser. Gai is a temporary name and this project is an early prototype.

<br>

## Objective
Some DSE projects offer AI assistant support through LLMs.txt but integrated chat may be useful for government partners:

 - **Accessible**: Some partners cannot easily install new software. Gai works fully in-browser without any external install.
 - **Private**: Users choose which endpoint their data goes to. DSE does not host servers for this.
 - **Independent**: Users can use this software without engaging DSE or its partners. They just open the web page.

Gai is vanilla JS for easy re-use in projects regardless of npm integration. See [spec.md](spec.md) for the design.

<br>

## Use without a build tool
Besides importing the ES modules in `js/` directly, a build produces minified single-file versions in `dist/` (see [DEVELOPING.md](DEVELOPING.md)): `gai.min.js` for ES modules and `gai.iife.min.js`, a classic script which defines the global `gai`. Load `gai.min.js` with `<script type="module">` (a plain `<script>` cannot use `import`).

<br>

## Development
See [DEVELOPING.md](DEVELOPING.md) for setup and [CONTRIBUTING.md](CONTRIBUTING.md) for how to contribute.

<br>

## License
Released under the BSD-3-Clause license. See [LICENSE.md](LICENSE.md).
