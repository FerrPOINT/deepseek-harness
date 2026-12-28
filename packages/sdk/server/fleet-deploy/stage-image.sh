#!/usr/bin/env bash
set -euo pipefail
if [ "$#" != 1 ]; then
  echo 'Usage: stage-image.sh NEW_BUILD_CONTEXT' >&2
  exit 2
fi
root="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
inputs=(packages/sdk/server packages/core/agent-loop packages/core/agent packages/core/session
  packages/llm/llm-pi-ai
  packages/session/session-persistence-jsonl packages/typert/generator tsdown.config.ts tsconfig.base.json)
git -C "$root" diff --quiet HEAD -- "${inputs[@]}"
if [ -n "$(git -C "$root" ls-files --others --exclude-standard -- "${inputs[@]}")" ]; then
  echo 'Commit the DSH Fleet image inputs before assembling a candidate' >&2
  exit 2
fi
node "$root/node_modules/typescript/bin/tsc" -b "$root/packages/core/agent-loop" \
  "$root/packages/sdk/server" "$root/packages/session/session-persistence-jsonl" "$root/packages/typert/generator" \
  "$root/packages/llm/llm-pi-ai"
mkdir -- "$1"
context="$(realpath -- "$1")"
recipe="$root/packages/sdk/server/fleet-deploy"
cp -- "$recipe/Dockerfile" "$recipe/package.json" "$recipe/package-lock.json" "$recipe/test-project-experience.mjs" "$context/"
cp -R -- "$root/packages/sdk/server/src/fleet" "$context/fleet"
cp -- "$root/packages/sdk/server/lib/types/fleet/"{task-scope,workflow-tools,forge-workspace,forge-review,forge-delivery,research-tool}.mjs "$context/fleet/"
for package in agent-loop session sdk-server llm-pi-ai; do
  case "$package" in
    sdk-server) source="$root/packages/sdk/server" ;;
    llm-pi-ai) source="$root/packages/llm/llm-pi-ai" ;;
    *) source="$root/packages/core/$package" ;;
  esac
  (
    cd "$source"
    node "$root/node_modules/tsdown/dist/run.mjs" --no-config --no-dts --format esm --target es2024 \
      --out-dir "$context/$package" lib/types/index.js
  )
  node --check "$context/$package/index.mjs"
  mv -- "$context/$package/index.mjs" "$context/$package.mjs"
  rmdir -- "$context/$package"
done
(
  cd "$root"
  node "$root/node_modules/tsdown/dist/run.mjs" --config-loader native \
    --filter @deepseek-ai/dsh-session-persistence-jsonl --logLevel warn
)
cp -- "$root/packages/session/session-persistence-jsonl/lib/worker.cjs" "$context/session-verifier.cjs"
node --check "$context/session-verifier.cjs"
git -C "$root" rev-parse HEAD > "$context/source-revision"
