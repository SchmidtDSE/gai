#!/usr/bin/env bash
# Builds the documentation site assets into _site-docs/:
#   _site-docs/jsdoc/          JSDoc HTML for js/
#   _site-docs/quickstart.html quickstart.md rendered through Comrak
# Requires node (for jsdoc via pnpm) and curl (to fetch Comrak if it is not
# already available). Comrak is hash-checked, like the other third-party
# downloads in this repo.
set -e

cd "$(dirname "$0")/.."

COMRAK_VERSION="1.4.0"
COMRAK_URL="https://github.com/kivikakk/comrak/releases/download/v${COMRAK_VERSION}/comrak-${COMRAK_VERSION}-x86_64-unknown-linux-musl"
COMRAK_SHA256="8f2ea782c1036dd8b336cb7298a1fc9bd998286540752ac210b1e727dce97478"

rm -rf _site-docs
mkdir -p _site-docs

# JSDoc -> _site-docs/jsdoc
pnpm exec jsdoc -c jsdoc.json

# Comrak -> _site-docs/quickstart.html
if command -v comrak >/dev/null 2>&1; then
  COMRAK="$(command -v comrak)"
else
  mkdir -p .tools
  COMRAK=".tools/comrak"
  if [ ! -e "$COMRAK" ]; then
    wget -q "$COMRAK_URL" -O "$COMRAK"
    echo "$COMRAK_SHA256  $COMRAK" | sha256sum --check --quiet
    chmod +x "$COMRAK"
  fi
fi

"$COMRAK" --extension table,strikethrough,autolink,tasklist --syntax-highlighting none quickstart.md -o _site-docs/quickstart.body.html
python3 - <<'EOF'
template = open("support/quickstart_template.html").read()
body = open("_site-docs/quickstart.body.html").read()
open("_site-docs/quickstart.html", "w").write(template.replace("<!--CONTENT-->", body))
EOF
rm _site-docs/quickstart.body.html

echo "Docs built in _site-docs/"
