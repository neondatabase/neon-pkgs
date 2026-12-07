#!/bin/sh
# Usage (from the repo root): design/cli-init-partial-summary/capture.sh <variant a|b> <mode deps|envpull> <out.png>
set -e
here=$(cd "$(dirname "$0")" && pwd)
cp "$here/capture.test.ts" packages/cli/src/commands/zz_capture.test.ts
trap 'rm -f packages/cli/src/commands/zz_capture.test.ts' EXIT
(cd packages/cli && NO_COLOR=1 NEON_DESIGN_VARIANT="$1" CAPTURE_MODE="$2" CAPTURE_OUT="$3.txt" pnpm exec vitest run src/commands/zz_capture.test.ts >/dev/null)
node "$here/render.mjs" "$3.txt" "$3"
