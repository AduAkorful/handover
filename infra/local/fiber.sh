#!/usr/bin/env bash
# Local Fiber test nodes for Handover experiments.
# Each node is a separate fnn process with its own data folder, key and ports, on CKB testnet.
#
#   ./fiber.sh init      create node folders and keys (once)
#   ./fiber.sh start [NAME...]    start every node, or the named ones
#   ./fiber.sh stop [NAME...]     stop every node, or the named ones
#   ./fiber.sh restart NAME...    stop then start the named nodes
#   ./fiber.sh status    show which nodes are running
#   ./fiber.sh info      show each node's pubkey, peer address and testnet funding address
#   ./fiber.sh logs NAME tail a node's log
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
BIN="$HERE/bin"
NODES="$HERE/nodes"
SECRET_FILE="$NODES/.secret"

# Node name -> ports. Order matters for start/stop.
NAMES=(buyer hub deliverer)
declare -A FIBER_PORT=([buyer]=8240 [hub]=8241 [deliverer]=8242)
declare -A RPC_PORT=([buyer]=8340 [hub]=8341 [deliverer]=8342)
fiber_port() { echo "${FIBER_PORT[$1]}"; }
rpc_port() { echo "${RPC_PORT[$1]}"; }
names() { printf '%s\n' "${NAMES[@]}"; }

rpc() { # port method params-json
  curl -sS -X POST "http://127.0.0.1:$1" -H 'content-type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$2\",\"params\":[${3:-}]}"
}

cmd_init() {
  [[ -x "$BIN/fnn" ]] || { echo "fnn not found in $BIN"; exit 1; }
  mkdir -p "$NODES"
  if [[ ! -f "$SECRET_FILE" ]]; then
    umask 077
    openssl rand -hex 24 > "$SECRET_FILE"
  fi
  for n in $(names); do
    local dir="$NODES/$n"
    if [[ -d "$dir" ]]; then echo "$n: exists, skipped"; continue; fi
    mkdir -p "$dir/ckb"
    ( umask 077; openssl rand -hex 32 > "$dir/ckb/key" )
    # Official testnet config, isolated: no bootnodes, no address announcement,
    # local ports per node. RPC stays on 127.0.0.1.
    sed -e "s#/ip4/0.0.0.0/tcp/8228#/ip4/127.0.0.1/tcp/$(fiber_port "$n")#" \
        -e "s#127.0.0.1:8227#127.0.0.1:$(rpc_port "$n")#" \
        -e '/bootnode_addrs:/,/announce_listening_addr/{/^    - "\/ip4/d}' \
        -e 's/bootnode_addrs:/bootnode_addrs: []/' \
        -e 's/announce_listening_addr: true/announce_listening_addr: false/' \
        "$BIN/config/testnet/config.yml" > "$dir/config.yml"
    # The hub's backend answers each connection request itself (apps/backend/src/rooms.ts), so the node mustn't.
    if [[ "$n" == hub ]]; then
      sed -i 's/^  chain: testnet$/&\n  auto_accept_channel_ckb_funding_amount: 0/' "$dir/config.yml"
    fi
    echo "$n: created"
  done
}

cmd_start() {
  local pw; pw="$(cat "$SECRET_FILE")"
  for n in ${@:-$(names)}; do
    local dir="$NODES/$n"
    if [[ -f "$dir/fnn.pid" ]] && kill -0 "$(cat "$dir/fnn.pid")" 2>/dev/null; then
      echo "$n: already running"; continue
    fi
    FIBER_SECRET_KEY_PASSWORD="$pw" RUST_LOG="${RUST_LOG:-info}" \
      nohup "$BIN/fnn" -c "$dir/config.yml" -d "$dir" >> "$dir/fnn.log" 2>&1 &
    echo $! > "$dir/fnn.pid"
    echo "$n: started (pid $!, rpc 127.0.0.1:$(rpc_port "$n"))"
  done
}

cmd_stop() {
  for n in ${@:-$(names)}; do
    local pidf="$NODES/$n/fnn.pid"
    if [[ -f "$pidf" ]] && kill -0 "$(cat "$pidf")" 2>/dev/null; then
      kill "$(cat "$pidf")" && echo "$n: stopped"
    fi
    rm -f "$pidf"
  done
}

cmd_status() {
  for n in $(names); do
    local pidf="$NODES/$n/fnn.pid"
    if [[ -f "$pidf" ]] && kill -0 "$(cat "$pidf")" 2>/dev/null; then
      echo "$n: running (pid $(cat "$pidf"))"
    else
      echo "$n: stopped"
    fi
  done
}

cmd_info() {
  for n in $(names); do
    local p; p=$(rpc_port "$n")
    local out; out=$(rpc "$p" node_info) || { echo "$n: not reachable"; continue; }
    local pid; pid=$(sed 's/\x1b\[[0-9;]*m//g' "$NODES/$n/fnn.log" | grep -o "tcp/$(fiber_port "$n")/p2p/Qm[1-9A-HJ-NP-Za-km-z]*" | tail -1 | sed 's#.*/p2p/##')
    echo "$out" | node "$HERE/node-info.mjs" "$n" "$(fiber_port "$n")" "$pid"
  done
}

case "${1:-}" in
  init) cmd_init ;;
  start) shift; cmd_start "$@" ;;
  stop) shift; cmd_stop "$@" ;;
  restart) shift; cmd_stop "$@"; sleep 2; cmd_start "$@" ;;
  status) cmd_status ;;
  info) cmd_info ;;
  logs) tail -n "${3:-50}" -f "$NODES/$2/fnn.log" ;;
  *) sed -n '2,12p' "$0"; exit 1 ;;
esac
