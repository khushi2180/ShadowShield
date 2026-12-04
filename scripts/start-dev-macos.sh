#!/usr/bin/env bash
set -euo pipefail

# ShadowShield V2 — Local macOS Development Startup Helper (M7)
# Safely verifies or starts the local Rust IPC daemon via authenticated Health
# without deleting locks, elevating privileges, printing tokens, or installing
# persistent background login services.

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RUNTIME_DIR="$HOME/Library/Application Support/ShadowShield/run"
SOCKET_PATH="$RUNTIME_DIR/agent.sock"
TOKEN_PATH="$RUNTIME_DIR/auth.token"

LAUNCH_DESKTOP=false
VERIFY_ONLY=false

for arg in "$@"; do
  case "$arg" in
    --desktop)
      LAUNCH_DESKTOP=true
      ;;
    --verify-only)
      VERIFY_ONLY=true
      ;;
    --help|-h)
      cat <<'EOF'
Usage: ./scripts/start-dev-macos.sh [--verify-only] [--desktop]

Options:
  --verify-only   Check executable availability and existing agent Health without starting processes.
  --desktop       Also launch the Desktop Tray UI after verifying an authenticated Health check.
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

AGENT_BIN=""
if [ -x "$REPO_ROOT/target/debug/shadowshield-agent" ]; then
  AGENT_BIN="$REPO_ROOT/target/debug/shadowshield-agent"
elif [ -x "$REPO_ROOT/target/release/shadowshield-agent" ]; then
  AGENT_BIN="$REPO_ROOT/target/release/shadowshield-agent"
else
  echo "Error: shadowshield-agent executable not found in target/debug or target/release." >&2
  echo "Build it first with: cargo build --workspace" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Error: node is required to perform authenticated UDS Health verification." >&2
  exit 1
fi

check_authenticated_health() {
  node - "$SOCKET_PATH" "$TOKEN_PATH" <<'NODE'
const fs = require('fs');
const net = require('net');

const [socketPath, tokenPath] = process.argv.slice(2);
if (!fs.existsSync(socketPath) || !fs.existsSync(tokenPath)) {
  process.exit(2);
}

let token;
try {
  token = fs.readFileSync(tokenPath, 'utf8').trim();
} catch {
  process.exit(2);
}
if (!token) {
  process.exit(2);
}

const encodeFrame = (obj) => {
  const json = Buffer.from(JSON.stringify(obj), 'utf8');
  const hdr = Buffer.alloc(4);
  hdr.writeUInt32LE(json.length, 0);
  return Buffer.concat([hdr, json]);
};

const client = net.createConnection(socketPath);
client.setTimeout(2500);

let buf = Buffer.alloc(0);
let step = 0;

const sendNext = () => {
  if (step === 0) {
    client.write(encodeFrame({
      protocol_version: 1,
      request_id: 'startup-auth-1',
      type: 'Authenticate',
      payload: { token },
    }));
  } else if (step === 1) {
    client.write(encodeFrame({
      protocol_version: 1,
      request_id: 'startup-hello-2',
      type: 'Hello',
      payload: { extension_version: '2.0.0', protocol_version: 1 },
    }));
  } else if (step === 2) {
    client.write(encodeFrame({
      protocol_version: 1,
      request_id: 'startup-health-3',
      type: 'Health',
      payload: {},
    }));
  }
};

client.on('connect', sendNext);
client.on('timeout', () => {
  client.destroy();
  process.exit(3);
});
client.on('error', () => {
  process.exit(2);
});
client.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  if (buf.length < 4) return;
  const len = buf.readUInt32LE(0);
  if (len === 0 || len > 1048576 || buf.length < 4 + len) return;
  const frameBytes = buf.subarray(4, 4 + len);
  buf = buf.subarray(4 + len);
  let msg;
  try {
    msg = JSON.parse(frameBytes.toString('utf8'));
  } catch {
    client.destroy();
    process.exit(4);
  }
  if (step === 0 && msg.type === 'AuthenticateResponse' && msg.payload?.authenticated === true) {
    step = 1;
    sendNext();
  } else if (step === 1 && msg.type === 'HelloResponse' && msg.payload?.compatible === true) {
    step = 2;
    sendNext();
  } else if (
    step === 2 &&
    msg.type === 'HealthResponse' &&
    msg.payload?.agent_running === true
  ) {
    console.log(
      `Health OK: agent_running=${msg.payload.agent_running} inspection_engine_available=${msg.payload.inspection_engine_available} protocol_version=${msg.payload.protocol_version}`
    );
    client.end();
    process.exit(0);
  } else {
    client.destroy();
    process.exit(4);
  }
});
NODE
}

echo "ShadowShield V2 macOS Local Startup"
echo "-----------------------------------"
echo "Agent binary: $AGENT_BIN"

if check_authenticated_health; then
  echo "[OK] Existing healthy shadowshield-agent detected (no duplicate daemon started)."
else
  if [ "$VERIFY_ONLY" = true ]; then
    echo "[OFFLINE] No healthy shadowshield-agent detected (--verify-only set)."
    exit 1
  fi

  echo "Starting shadowshield-agent (single-instance lock managed by daemon)..."
  nohup "$AGENT_BIN" >/dev/null 2>&1 &
  AGENT_PID=$!

  READY=false
  for _ in $(seq 1 20); do
    if check_authenticated_health; then
      READY=true
      break
    fi
    if ! kill -0 "$AGENT_PID" 2>/dev/null; then
      echo "Error: shadowshield-agent exited unexpectedly during startup." >&2
      exit 1
    fi
    sleep 0.25
  done

  if [ "$READY" != true ]; then
    echo "Error: Timed out waiting for authenticated Health check from shadowshield-agent." >&2
    exit 1
  fi
  echo "[OK] shadowshield-agent started and verified (PID: $AGENT_PID)."
fi

if [ "$LAUNCH_DESKTOP" = true ]; then
  if [ -d "$REPO_ROOT/apps/desktop/node_modules" ]; then
    echo "Launching ShadowShield Desktop Tray..."
    npm --prefix "$REPO_ROOT/apps/desktop" run tauri dev &
  else
    echo "Warning: apps/desktop/node_modules not installed; run 'npm --prefix apps/desktop ci' first." >&2
  fi
fi

cat <<EOF

Next component commands (all relative to $REPO_ROOT):
  Desktop Tray:       npm --prefix apps/desktop run tauri dev
  VS Code Host:       Open repo in VS Code -> Run Extension (F5), or:
                      code --extensionDevelopmentPath="$REPO_ROOT/apps/vscode" "$REPO_ROOT"
  Chrome Native Host: ./scripts/setup-native-host-macos.sh <CHROME_EXTENSION_ID>
                      (Load unpacked extension from apps/extension/ in chrome://extensions)
EOF
