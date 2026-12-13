#!/bin/bash
# Builds `agenttool-touchid` (macOS Secure Enclave Touch ID signer for the
# Collab person desk) and verifies its software-key test binary.
#
# Usage:
#   ./build.sh           # build, verify with software keys, install to ~/.local/bin/agenttool-touchid
#   ./build.sh --check   # build & verify with software keys; install nothing
#   ./build.sh --test-bin <path>  # build ONLY the software-key test binary to <path>
set -eu

cd "$(dirname "$0")"
if [ "$(uname -s)" != "Darwin" ]; then
  echo "agenttool-touchid requires macOS (Darwin)." >&2
  exit 1
fi
xcrun --find swiftc >/dev/null 2>&1 || {
  echo "Apple Command Line Tools (swiftc) not found. Install with: xcode-select --install" >&2
  exit 1
}

sw() {
  swiftc -O -swift-version 5 -suppress-warnings -target "$(uname -m)-apple-macos14.0" "$@"
}

if [ "${1:-}" = "--test-bin" ] && [ -n "${2:-}" ]; then
  mkdir -p "$(dirname "$2")"
  sw core.swift softkeys.swift main.swift -o "$2"
  chmod 755 "$2"
  exit 0
fi

case "$#:${1:-}" in
  0:|1:--check) ;;
  *) echo "usage: build.sh [--check | --test-bin <path>]" >&2; exit 2 ;;
esac

tmp=$(mktemp -d "${TMPDIR:-/tmp}/agenttool-touchid-build-XXXXXX")
trap 'rm -rf "$tmp"' EXIT

sw core.swift enclave.swift main.swift -o "$tmp/agenttool-touchid"
sw core.swift softkeys.swift main.swift -o "$tmp/agenttool-touchid-test"

# Smoke-check the software-key build (init + sign) without touching the Secure Enclave.
test_key="$tmp/test-key.json"
"$tmp/agenttool-touchid-test" init --key-file "$test_key" >/dev/null
printf '{"challenge":"test-challenge-123","rp_id":"localhost","origin":"http://localhost:17778","reason":"Self check"}' \
  | "$tmp/agenttool-touchid-test" sign --key-file "$test_key" \
  | grep -q '"signature"'

if [ "${1:-}" = "--check" ]; then
  echo "checked: agenttool-touchid built & verified (--check; nothing installed)"
  exit 0
fi

mkdir -p "$HOME/.local/bin"
if [ -e "$HOME/.local/bin/agenttool-touchid" ] && ! cmp -s "$tmp/agenttool-touchid" "$HOME/.local/bin/agenttool-touchid"; then
  cp -p "$HOME/.local/bin/agenttool-touchid" "$HOME/.local/bin/agenttool-touchid.previous"
fi
install -m 755 "$tmp/agenttool-touchid" "$HOME/.local/bin/agenttool-touchid"
echo "installed: $HOME/.local/bin/agenttool-touchid"
