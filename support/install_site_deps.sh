#!/usr/bin/env bash
# Downloads third party assets for the landing page (not committed) and
# verifies their hashes. Hashes are recorded in support/dep_hashes.json.
# Fonts are from google/fonts at a pinned commit; the JS/WASM assets are
# pinned to exact versions. Licenses are downloaded alongside so the
# deployed site can carry them (OFL requires the license to accompany the
# fonts).
set -e

cd "$(dirname "$0")/.."

VENDOR=landing/third_party
FONTS_COMMIT=1179807583d55291a13604e30b6affd988d08bb4
mkdir -p "$VENDOR/kalk" "$VENDOR/prism" "$VENDOR/fonts" "$VENDOR/licenses"

download() {
  local url="$1"
  local dest="$2"
  if [ ! -e "$dest" ]; then
    wget -q "$url" -O "$dest"
  fi
}

download "https://cdn.jsdelivr.net/npm/@paddim8/kalk@3.2.3/kalk.js" "$VENDOR/kalk/kalk.js"
download "https://cdn.jsdelivr.net/npm/@paddim8/kalk@3.2.3/kalk_bg.js" "$VENDOR/kalk/kalk_bg.js"
download "https://cdn.jsdelivr.net/npm/@paddim8/kalk@3.2.3/kalk_bg.wasm" "$VENDOR/kalk/kalk_bg.wasm"
download "https://cdnjs.cloudflare.com/ajax/libs/prism/1.30.0/prism.min.js" "$VENDOR/prism/prism.min.js"
download "https://cdnjs.cloudflare.com/ajax/libs/prism/1.30.0/themes/prism-tomorrow.min.css" "$VENDOR/prism/prism-tomorrow.min.css"
download "https://raw.githubusercontent.com/google/fonts/$FONTS_COMMIT/ofl/bricolagegrotesque/BricolageGrotesque%5Bopsz%2Cwdth%2Cwght%5D.ttf" "$VENDOR/fonts/BricolageGrotesque.ttf"
download "https://raw.githubusercontent.com/google/fonts/$FONTS_COMMIT/ofl/crimsonpro/CrimsonPro%5Bwght%5D.ttf" "$VENDOR/fonts/CrimsonPro.ttf"
download "https://raw.githubusercontent.com/google/fonts/$FONTS_COMMIT/ofl/crimsonpro/CrimsonPro-Italic%5Bwght%5D.ttf" "$VENDOR/fonts/CrimsonPro-Italic.ttf"
download "https://raw.githubusercontent.com/google/fonts/$FONTS_COMMIT/ofl/dmmono/DMMono-Regular.ttf" "$VENDOR/fonts/DMMono-Regular.ttf"
download "https://raw.githubusercontent.com/google/fonts/$FONTS_COMMIT/ofl/dmmono/DMMono-Medium.ttf" "$VENDOR/fonts/DMMono-Medium.ttf"
download "https://cdn.jsdelivr.net/npm/@paddim8/kalk@3.2.3/LICENSE" "$VENDOR/licenses/kalk-LICENSE"
download "https://raw.githubusercontent.com/PrismJS/prism/v1.30.0/LICENSE" "$VENDOR/licenses/prism-LICENSE"
download "https://raw.githubusercontent.com/google/fonts/$FONTS_COMMIT/ofl/bricolagegrotesque/OFL.txt" "$VENDOR/licenses/bricolagegrotesque-OFL.txt"
download "https://raw.githubusercontent.com/google/fonts/$FONTS_COMMIT/ofl/crimsonpro/OFL.txt" "$VENDOR/licenses/crimsonpro-OFL.txt"
download "https://raw.githubusercontent.com/google/fonts/$FONTS_COMMIT/ofl/dmmono/OFL.txt" "$VENDOR/licenses/dmmono-OFL.txt"

sha256sum --check --quiet <<HASHES
88989df4b724c81cd209c5681eb8ca60ab2b12149783611c67d272323fa3ebd3  landing/third_party/kalk/kalk.js
65c207ce21f8d6a49865b812cc13a79a5b01a6f2675824ec8cb34e80ee3c2d44  landing/third_party/kalk/kalk_bg.js
b90a721737e482561674d55a64f9f51597c933b847cce294a896ea7f21991043  landing/third_party/kalk/kalk_bg.wasm
a4a8b1f682003b325dc9754e825ed0ba12ebac8fac5433b520eb43d6b24da11b  landing/third_party/prism/prism.min.js
1b15fe2971998a048aebb60f26f6eed76122071db9ef3b995abd003224f52a98  landing/third_party/prism/prism-tomorrow.min.css
413e7357809ddd12fd80a96a8a396de0e401638d4acd3cb3e37532f0472ac682  landing/third_party/fonts/BricolageGrotesque.ttf
a74dc11dcf2fbb1452064e42395a40a907ca630b49cff86012223785e52b2559  landing/third_party/fonts/CrimsonPro-Italic.ttf
16aa9fb7300a93637da51fac03a071b2ff08b6bbf65f99c794c25f040b58af6a  landing/third_party/fonts/CrimsonPro.ttf
fd327daf461db87b44a87def475d251bf03b997f7c07d9680592d75dbbfaad0b  landing/third_party/fonts/DMMono-Medium.ttf
55b4c98f123daebb3ed27947ba47b2af00554fc6284d639a540bcef5e6258ad2  landing/third_party/fonts/DMMono-Regular.ttf
be76b240aa4df60e8b245a6de54c805046759a1a991422fb9c25a70c7993410c  landing/third_party/licenses/kalk-LICENSE
2b947f0901a7ffcf08a89957da9783c0e9c6e72cb6ce8e959f501ab5409e4d2b  landing/third_party/licenses/prism-LICENSE
4b5a7d8f37f5602621c8a8d7358a6a2e71317e6c231c661e15aef0275d3e07ba  landing/third_party/licenses/bricolagegrotesque-OFL.txt
1820869bd5baa1c2d88fa87c89eea532cf9442d841008acab720654b7f82823d  landing/third_party/licenses/crimsonpro-OFL.txt
2bada5ea45c3c63b7f1ea1f88ce9672c9e4f0c42b2c3b7378949084fe55a3066  landing/third_party/licenses/dmmono-OFL.txt
HASHES
