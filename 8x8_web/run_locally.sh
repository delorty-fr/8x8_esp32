#!/usr/bin/env bash
# Local dev against the deployed backend. Uses the --dev build so public/vendor is a symlink to
# ../8x8_ui — edit the shared UI and just refresh the browser (no rebuild). Deploy uses the plain
# copy build instead (deploy.sh / npm run deploy).
node scripts/build.mjs --dev
npx wrangler@latest dev --remote
