#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 1 ]]; then
  echo "usage: $0 OUTPUT_EXECUTABLE" >&2
  exit 2
fi
repo=$(cd "$(dirname "$0")/.." && pwd)
output=$1
if [[ $output != /* ]]; then output="$PWD/$output"; fi
cd "$repo/speech/phonon-worker"
if [[ $(rustc --version) != 'rustc 1.94.0 '* ]]; then
  echo 'Rust 1.94.0 is required to build meter-tts' >&2
  exit 1
fi
cargo build --release --locked
install -m 755 target/release/meter-tts "$output"
