#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
cache=$1
target=$2
licenses=$3

# Build Meter's selected CrispASR speech backends, not the full CLI/server.
crisp_commit=328e046a018610c4ac0354b1cc0d6fe2a9694f8e
crisp_source=${CRISPASR_SOURCE:-$cache/crispasr}
if [[ ! -d $crisp_source/.git ]]; then
  git init -q "$crisp_source"
fi
if ! git -C "$crisp_source" rev-parse --verify HEAD >/dev/null 2>&1; then
  git -C "$crisp_source" fetch --depth 1 https://github.com/CrispStrobe/CrispASR.git "$crisp_commit"
  git -C "$crisp_source" checkout --detach FETCH_HEAD
fi
if [[ $(git -C "$crisp_source" rev-parse HEAD) != "$crisp_commit" ]]; then
  echo "Expected CrispASR commit $crisp_commit" >&2
  exit 1
fi
git -C "$crisp_source" submodule update --init --depth 1 ggml third_party/c2pa-audio

metal=OFF
arch_flags=()
if [[ $(uname -s) == Darwin ]]; then
  metal=ON
  arch_flags=(-DCMAKE_OSX_ARCHITECTURES=arm64)
fi
build="$cache/speech-build-$(uname -s)-$(uname -m)"
"${CMAKE_EXE:-cmake}" -S "$crisp_source" -B "$build" \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_PROJECT_crispasr_INCLUDE="$repo/dictation/speech-worker.cmake" \
  -DCRISPASR_BUILD_TESTS=OFF -DCRISPASR_BUILD_EXAMPLES=OFF -DCRISPASR_BUILD_SERVER=OFF \
  -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DCMAKE_DISABLE_FIND_PACKAGE_OpenMP=ON \
  -DGGML_METAL="$metal" -DGGML_METAL_EMBED_LIBRARY="$metal" -DBUILD_SHARED_LIBS=OFF "${arch_flags[@]}"
"${CMAKE_EXE:-cmake}" --build "$build" --target meter-speech --parallel "${BUILD_JOBS:-4}"
install -m 755 "$build/meter-speech" "$target"
cp "$crisp_source/LICENSE" "$licenses/CrispASR.txt"
cp "$crisp_source/ggml/LICENSE" "$licenses/CrispASR-ggml.txt"
