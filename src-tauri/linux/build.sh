#!/bin/sh
# Runs inside the image in ./Dockerfile.
set -e
mkdir -p /work
rsync -a --delete --exclude .git --exclude node_modules --exclude dist \
  --exclude src-tauri/target /source/ /work/
rsync -a --delete --exclude chrome-sandbox.bak /electron/ /work/src-tauri/linux/electron/
cd /work/src-tauri/linux/electron
# Nobody sees a word of Chromium's own, so one language of it is enough.
find locales -name '*.pak' ! -name en-US.pak -delete
cd /work
# A folder shared from Windows calls every file executable. The package makes
# the sandbox setuid once it is installed.
find . -type d -exec chmod 755 {} + -o -type f -exec chmod 644 {} +
(cd src-tauri/linux/electron && chmod 755 electron chrome-sandbox chrome_crashpad_handler)
chmod 755 src-tauri/linux/postinst
npm ci
npx tauri build --config src-tauri/tauri.deb.conf.json
cp /target/release/bundle/deb/*.deb /out/
