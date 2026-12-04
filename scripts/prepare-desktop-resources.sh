#!/usr/bin/env bash
set -euo pipefail

# ShadowShield M9 — Stage bundled Rust sidecars and extension assets for Tauri v2 packaging.
# Never copies auth tokens, sockets, or developer-specific environment files.

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TAURI_DIR="$REPO_ROOT/apps/desktop/src-tauri"
BIN_DIR="$TAURI_DIR/binaries"
RES_DIR="$TAURI_DIR/resources"

PROFILE="debug"
if [ "${1:-}" = "--release" ] || [ "${SHADOWSHIELD_PROFILE:-}" = "release" ]; then
  PROFILE="release"
elif [ "${1:-}" = "--debug" ]; then
  PROFILE="debug"
fi

TARGET_TRIPLE="$(rustc -vV | awk '/^host:/ {print $2}')"
if [ -z "$TARGET_TRIPLE" ]; then
  TARGET_TRIPLE="aarch64-apple-darwin"
fi

AGENT_SRC="$REPO_ROOT/target/$PROFILE/shadowshield-agent"
NH_SRC="$REPO_ROOT/target/$PROFILE/shadowshield-native-host"

# Always compile the requested profile (or release cleanly) so staged binaries are never stale.
if [ "$PROFILE" = "release" ]; then
  echo "Building Rust workspace binaries (profile: release)..."
  cargo build --manifest-path "$REPO_ROOT/Cargo.toml" --workspace --release
elif [ ! -x "$AGENT_SRC" ] || [ ! -x "$NH_SRC" ]; then
  echo "Building Rust workspace binaries (profile: debug)..."
  cargo build --manifest-path "$REPO_ROOT/Cargo.toml" --workspace
fi

mkdir -p "$BIN_DIR" "$RES_DIR/chrome-extension/dist"

cp "$AGENT_SRC" "$BIN_DIR/shadowshield-agent-$TARGET_TRIPLE"
cp "$NH_SRC" "$BIN_DIR/shadowshield-native-host-$TARGET_TRIPLE"
chmod 755 "$BIN_DIR/shadowshield-agent-$TARGET_TRIPLE" "$BIN_DIR/shadowshield-native-host-$TARGET_TRIPLE"

# Always build fresh Chrome extension, VS Code extension VSIX, and Desktop frontend dist
pnpm --dir "$REPO_ROOT/apps/extension" build
cp "$REPO_ROOT/apps/extension/manifest.json" "$RES_DIR/chrome-extension/manifest.json"
rm -rf "$RES_DIR/chrome-extension/dist"
cp -R "$REPO_ROOT/apps/extension/dist" "$RES_DIR/chrome-extension/dist"

pnpm --dir "$REPO_ROOT/apps/vscode" build
node "$REPO_ROOT/apps/vscode/scripts/package-vsix.mjs" "$RES_DIR/shadowshield.vsix"

pnpm --dir "$REPO_ROOT/apps/desktop" build

cp "$REPO_ROOT/installers/macos/native-messaging/com.shadowshield.agent.json" "$RES_DIR/com.shadowshield.agent.json"

echo "Staged desktop resources ($TARGET_TRIPLE):"
echo "  - $BIN_DIR/shadowshield-agent-$TARGET_TRIPLE"
echo "  - $BIN_DIR/shadowshield-native-host-$TARGET_TRIPLE"
echo "  - $RES_DIR/shadowshield.vsix"
echo "  - $RES_DIR/chrome-extension/"
echo "  - $RES_DIR/com.shadowshield.agent.json"
