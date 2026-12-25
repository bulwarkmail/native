#!/usr/bin/env bash
# Install the Maestro CLI for the iOS simulator tests into ~/.maestro and put
# it on the PATH of the job's later steps. Needs Java, which the runner has.
#
# For another version, change both lines: GitHub lists the sha256 of
# maestro.zip on the release page (github.com/mobile-dev-inc/Maestro/releases).
set -euo pipefail
VERSION=2.14.0
SHA256=8ec4d45b57d8fe1cabac5063fba93fe8badd1b0768a01918be2c192b28b96500

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
curl -fsSL --retry 3 -o "$TMP/maestro.zip" \
  "https://github.com/mobile-dev-inc/Maestro/releases/download/cli-$VERSION/maestro.zip"
echo "$SHA256  $TMP/maestro.zip" | shasum -a 256 -c -

# The archive holds one folder, maestro/, with bin/ and lib/.
unzip -q "$TMP/maestro.zip" -d "$TMP"
mkdir -p "$HOME/.maestro"
rm -rf "$HOME/.maestro/bin" "$HOME/.maestro/lib"
mv "$TMP/maestro/bin" "$TMP/maestro/lib" "$HOME/.maestro/"
echo "$HOME/.maestro/bin" >> "$GITHUB_PATH"
