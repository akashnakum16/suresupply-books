#!/bin/sh
# Builds the practice app into demo/dist (index.html + assets/).
set -e
cd "$(dirname "$0")/.."
npx vite build --config demo/vite.config.ts
sed 's#\.\./assets/#./assets/#g' demo/dist/demo/index.html > demo/dist/index.html
rm -rf demo/dist/demo
