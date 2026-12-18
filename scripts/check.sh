#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# Preserve the existing full check when no tier is specified.
tier=${1:-full}
case "$tier" in
  quick|integration|full) ;;
  *) echo "Usage: $0 [quick|integration|full]" >&2; exit 2 ;;
esac

if [[ $tier != integration ]]; then
  files=(contracts/openapi.generated.json go/internal/protocol/api.gen.go go/internal/protocol/testdata/frames.json)
  before=$(mktemp -d)
  trap 'rm -rf "$before"' EXIT
  for file in "${files[@]}"; do cp "$file" "$before/$(basename "$file")"; done
  ./scripts/generate.sh
  for file in "${files[@]}"; do cmp "$file" "$before/$(basename "$file")"; done
  ./node_modules/.bin/tsc --noEmit
  (
    cd go
    test -z "$(gofmt -l cmd internal)"
    if [[ $tier == full ]]; then
      go test -race ./...
    else
      go test -short ./...
    fi
    go vet ./...
  )
  node scripts/claude-empty-input-test.ts
  node scripts/claude-episode-mode-test.ts
  node scripts/dictation-worker-discovery-test.mjs
  node scripts/stream-frames-test.mjs
  node --test server/*.test.ts
  node scripts/file-diffs-test.mjs
  node scripts/mermaid-catalog-test.mjs
  node scripts/context-breakdown-test.mjs
  node scripts/terminal-layout-test.mjs
fi
if [[ $tier == quick ]]; then exit 0; fi

if [[ $tier == full && $(uname -s) == Darwin ]]; then ./scripts/macos-icon-test.sh; fi
mkdir -p .bin
(cd go && go build -buildvcs=false -o ../.bin/workspace ./cmd/workspace)
node scripts/auth-test.mjs
node scripts/models-test.mjs
node scripts/claude-relay-date-test.ts
node scripts/claude-cache-diagnostics-test.ts
node scripts/claude-replay-cache-test.ts
node scripts/tts-install-test.mjs
node scripts/tts-fixture-test.mjs
node scripts/tts-integration-test.mjs
node scripts/tts-go-e2e.mjs
node scripts/claude-provider-test.mjs
node scripts/claude-pool-race-test.mjs
node scripts/claude-inventory-test.mjs
node scripts/claude-session-activity-test.mjs
node scripts/claude-session-guard-test.mjs
node scripts/transcript-error-test.mjs
node scripts/search-test.mjs
node scripts/code-search-test.mjs
node scripts/history-test.mjs
node scripts/background-queue-test.mjs
node scripts/background-integration.mjs
node scripts/tool-clock-test.mjs
node scripts/web-fetch-test.mjs
node scripts/compaction-test.mjs
node scripts/conduit-test.mjs
node scripts/scheduler-test.mjs
node scripts/tree-test.mjs
node scripts/integration.mjs
python3 scripts/tui-smoke.py
