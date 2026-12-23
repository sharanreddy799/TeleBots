#!/bin/sh
# Downloads the speech models and checks them. Usage: scripts/get-models.sh [directory]  (default: ./models)
#   Voice:  Kitten TTS nano (Apache-2.0)       Reply: Moonshine base English (MIT)
#   Finding speech: Silero VAD (MIT)
set -eu

DIR=${1:-$(cd "$(dirname "$0")/.." && pwd)/models}
BASE=https://github.com/k2-fsa/sherpa-onnx/releases/download
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

get() {
  curl -fsSL -o "$WORK/$3" "$BASE/$1/$3"
  echo "$2  $WORK/$3" | sha256sum -c - >/dev/null
}
unpack() {
  rm -rf "${DIR:?}/$2"
  mkdir -p "$DIR/$2"
  tar xjf "$WORK/$1" -C "$DIR/$2" --strip-components=1 --exclude='*/test_wavs' --exclude='*/espeak-ng-data'
}
get tts-models 0345a8a2f4a710cb8f7912c9a731ded8b3e1e69b33a871efa95c2e64651518fe kitten-nano-en-v0_2-fp16.tar.bz2
get asr-models 43232c1d13013d37317163baec3135bd771a186a4356f28c889bab453bb0e891 sherpa-onnx-moonshine-base-en-quantized-2026-02-27.tar.bz2
get asr-models 9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6 silero_vad.onnx
unpack kitten-nano-en-v0_2-fp16.tar.bz2 tts
unpack sherpa-onnx-moonshine-base-en-quantized-2026-02-27.tar.bz2 stt
cp "$WORK/silero_vad.onnx" "$DIR/"
echo "Models are in $DIR"
