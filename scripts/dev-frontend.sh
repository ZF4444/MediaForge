#!/bin/sh
set -eu

# Both the normal Compose startup and one-off builds share dependencies and output.
exec 9>/root/.npm/mediaforge-frontend.lock
flock 9

stamp=node_modules/.mediaforge-dependencies
fingerprint=$(
  sha256sum package.json package-lock.json
  if [ -f .npmrc ]; then sha256sum .npmrc; fi
  node -p '[process.version, process.platform, process.arch, process.report.getReport().header.glibcVersionRuntime].join(":")'
  npm --version
)

if [ -x node_modules/.bin/vite ] && [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$fingerprint" ]; then
  echo 'Reusing frontend dependencies'
else
  rm -f "$stamp"
  npm ci --prefer-offline --no-audit
  printf '%s\n' "$fingerprint" > "$stamp"
fi

npm run build
