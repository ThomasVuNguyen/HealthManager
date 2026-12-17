#!/usr/bin/env bash
# Copies the viewer's third-party libraries from node_modules into public/vendor,
# so the app serves them itself (no CDN). Run after changing their versions.
set -euo pipefail
cd "$(dirname "$0")/.."
V=public/vendor
rm -rf "$V" && mkdir -p "$V/pdfjs"
cp node_modules/pdfjs-dist/build/pdf.min.mjs node_modules/pdfjs-dist/build/pdf.worker.min.mjs "$V/pdfjs/"
cp -R node_modules/pdfjs-dist/cmaps node_modules/pdfjs-dist/standard_fonts "$V/pdfjs/"
cp node_modules/xlsx/dist/xlsx.full.min.js "$V/"
cp node_modules/mammoth/mammoth.browser.min.js "$V/"
cp node_modules/dompurify/dist/purify.min.js "$V/"
cp node_modules/marked/marked.min.js "$V/"
echo "vendored into $V"
