#!/usr/bin/env bash
# Runs the hub on Render: the Fiber node and the backend side by side, both keeping their files
# on the attached disk. If either stops, the other is stopped too and Render starts both again.
#
#   DATA    where the disk is mounted (default /data)
#   FIBER_SECRET_KEY_PASSWORD   locks the node's key file. Render makes it once; never change it
#   PORT    the public port, set by Render
set -euo pipefail
cd "$(dirname "$0")/../.."

DATA="${DATA:-/data}"
BIN=infra/render/bin
NODE_DIR="$DATA/node"
P2P_PORT="${P2P_PORT:-8228}" RPC_PORT="${RPC_PORT:-8227}"
: "${FIBER_SECRET_KEY_PASSWORD:?set it once and never change it}"
# Without the disk everything would look fine until the first restart wiped people's promises.
if [[ -n "${RENDER:-}" ]] && ! mountpoint -q "$DATA"; then
  echo "No disk at $DATA. Attach one before starting: without it every restart loses people's money." >&2
  exit 1
fi

umask 077
mkdir -p "$NODE_DIR/ckb" "$DATA/backend"
if [[ ! -f "$NODE_DIR/ckb/key" ]]; then
  # A node with records but no key means something went wrong with the disk: a new key would hide it.
  [[ ! -e "$NODE_DIR/fiber" ]] || { echo "The node's key is missing but its records are there. Not starting." >&2; exit 1; }
  node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))' > "$NODE_DIR/ckb/key.new"
  mv "$NODE_DIR/ckb/key.new" "$NODE_DIR/ckb/key"
fi

# The official testnet settings, made private: no other nodes are looked up, nothing is announced,
# and both ports answer only inside this machine. The backend answers each connection request
# itself (apps/backend/src/rooms.ts), so the node mustn't.
sed -e "s#/ip4/0.0.0.0/tcp/8228#/ip4/127.0.0.1/tcp/$P2P_PORT#" \
    -e "s#127.0.0.1:8227#127.0.0.1:$RPC_PORT#" \
    -e '/bootnode_addrs:/,/announce_listening_addr/{/^    - "\/ip4/d}' \
    -e 's/bootnode_addrs:/bootnode_addrs: []/' \
    -e 's/announce_listening_addr: true/announce_listening_addr: false/' \
    -e 's/^  chain: testnet$/&\n  auto_accept_channel_ckb_funding_amount: 0/' \
    "$BIN/config/testnet/config.yml" > "$NODE_DIR/config.yml"

node_pid="" app_pid=""
# The backend goes first, so nothing is asked of a node that's closing.
finish() {
  trap '' TERM INT
  [[ -z "$app_pid" ]] || { kill "$app_pid" 2>/dev/null || true; wait "$app_pid" 2>/dev/null || true; }
  [[ -z "$node_pid" ]] || { kill "$node_pid" 2>/dev/null || true; wait "$node_pid" 2>/dev/null || true; }
}
trap 'finish; exit 0' TERM INT

RUST_LOG="${RUST_LOG:-warn}" "$BIN/fnn" -c "$NODE_DIR/config.yml" -d "$NODE_DIR" &
node_pid=$!
info='{"jsonrpc":"2.0","id":1,"method":"node_info","params":[]}'
for i in $(seq 120); do
  up="$(curl -fsS -m 2 -H 'content-type: application/json' -d "$info" "http://127.0.0.1:$RPC_PORT" 2>/dev/null)" && break
  kill -0 "$node_pid" 2>/dev/null || { echo "The Fiber node stopped while starting." >&2; exit 1; }
  [[ $i -lt 120 ]] || { echo "The Fiber node didn't answer in 2 minutes." >&2; finish; exit 1; }
  sleep 1 & wait $! || true
done
# Shows the testnet address to fund.
node infra/local/node-info.mjs hub "$P2P_PORT" - <<< "$up"

at="${RENDER_EXTERNAL_HOSTNAME:+/dns4/$RENDER_EXTERNAL_HOSTNAME/tcp/443/wss}"
HOST="${HOST:-0.0.0.0}" DATA_DIR="$DATA/backend" HUB_RPC="http://127.0.0.1:$RPC_PORT" HUB_WS="ws://127.0.0.1:$P2P_PORT" \
HUB_NODE_AT="${HUB_NODE_AT:-$at}" HAT="${HAT:-ckb-testnet}" \
  env -u FIBER_SECRET_KEY_PASSWORD node --disable-warning=ExperimentalWarning apps/backend/src/main.ts &
app_pid=$!

code=0
wait -n "$node_pid" "$app_pid" || code=$?
echo "One of the two stopped (code $code). Stopping the other so Render starts both again." >&2
finish
exit 1
