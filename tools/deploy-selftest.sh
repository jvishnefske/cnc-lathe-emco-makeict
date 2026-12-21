#!/usr/bin/env bash
# `just deploy usb` and `just deploy lan`, for real, with no lathe and no
# board: the real mwctl, two real nodes on this machine, and the simulated
# PC Turn 50 as the only machine there is.
#
#   tools/deploy-selftest.sh          (after `just build`; `just check deploy` does both)
#
# What it starts, all on loopback, all stopped by PID when it ends:
#
#   zenohd             the router, tcp/127.0.0.1:$base, no scouting
#   socat              a PTY pair: one end is the unit node's local serial
#                      port (MW_POSIX_NODE_LOCAL_SERIAL), the other is what
#                      `just deploy usb` is given, as a /dev/ttyUSB* would be
#   emco-lathe-node    the unit's node, driver `sim` (cnc-sim): the physical
#                      payload's machine channels bind to its points
#   emco-lathe-node    the process model's node, no driver
#
# What it checks is in the `step` lines below. Every deploy goes through the
# justfile's recipe, so the recipe, tools/mw-deploy.sh and mwctl are the ones
# a board gets.
#
# NOT covered here: a real USB cable and its UART, a KD240, mutual TLS to a
# mesh router, a PKCS#11 signer, and any machine. The simulator moves nothing.
#
# Environment: EMCO_SELFTEST_PORT (the router's port; the two nodes' HTTP
# ports are the next two) [17460], EMCO_SELFTEST_KEEP=1 keeps the work
# directory and its logs.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

base=${EMCO_SELFTEST_PORT:-17460}
router=tcp/127.0.0.1:$base
unit=00000000e3c0a001
process=00000000e3c0a002
node_bin=$root/cnc/target/release/emco-lathe-node
MWCTL=${MWCTL:-mwctl}

for tool in "$MWCTL" zenohd z_sub socat just; do
    command -v "$tool" >/dev/null 2>&1 || { echo "deploy-selftest: no '$tool' on PATH (run inside 'nix develop')" >&2; exit 1; }
done
[[ -x "$node_bin" ]] || { echo "deploy-selftest: $node_bin is missing: run 'just build'" >&2; exit 1; }
for p in physical process; do
    [[ -s "cnc/target/wasm32-unknown-unknown/release/cnc_$p.wasm" ]] \
        || { echo "deploy-selftest: cnc_$p.wasm is missing: run 'just build'" >&2; exit 1; }
done

work=$(mktemp -d)
pids=()
status=1
cleanup() {
    # Each process this script started, by its PID, and nothing else.
    for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
    for pid in "${pids[@]}"; do
        for _ in $(seq 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
        if kill -0 "$pid" 2>/dev/null; then kill -9 "$pid" 2>/dev/null || true; fi
    done
    if [[ "$status" -ne 0 ]]; then
        echo "---- logs ($work)" >&2
        tail -n 15 "$work"/*.log >&2 || true
    fi
    if [[ -n "${EMCO_SELFTEST_KEEP:-}" ]]; then echo "kept: $work"; else rm -rf "$work"; fi
}
trap cleanup EXIT

n=0
step() { n=$((n + 1)); printf '\n\033[1m== %d. %s\033[0m\n' "$n" "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
# expect <text> <what>: $out contains it.
expect() { grep -qF -- "$1" <<<"$out" || { printf '%s\n' "$out" >&2; fail "${2:-expected: $1}"; }; }

# The operator's own signer and config must not leak in: the test claims
# with a key it makes, and says so when it is unsigned.
unset MW_SIGNER MW_HIL_KEY MW_HIL_PKCS11 EMCO_ZENOH EMCO_ZENOH_TLS_DIR EMCO_DEPLOY_CONFIRM EMCO_BINDING EMCO_WASM_DIR
export XDG_CONFIG_HOME=$work/xdg
export MWCTL

# `just deploy ...` as an operator types it; output kept in $out, status in $rc.
deploy() {
    printf '$ just deploy %s\n' "$*"
    set +e
    out=$(just deploy "$@" 2>&1 </dev/null | tr '\r' '\n' | grep -v '^  step ')
    rc=${PIPESTATUS[0]}
    set -e
    printf '%s\n' "$out"
}
status_of() { # the node's payload status, over the serial port or Zenoh
    "$MWCTL" "$@" info 2>/dev/null | sed -n 's/^payload status: *//p'
}

# ------------------------------------------------------------ the bench

cat >"$work/zenohd.json5" <<EOF
{
  mode: "router",
  listen: { endpoints: ["$router"] },
  scouting: { multicast: { enabled: false }, gossip: { enabled: false } },
}
EOF
zenohd -c "$work/zenohd.json5" >"$work/zenohd.log" 2>&1 &
pids+=($!)
socat -d -d "pty,raw,echo=0,link=$work/node.tty" "pty,raw,echo=0,link=$work/host.tty" >"$work/socat.log" 2>&1 &
pids+=($!)
for _ in $(seq 50); do [[ -e "$work/node.tty" ]] && [[ -e "$work/host.tty" ]] && break; sleep 0.1; done
[[ -e "$work/host.tty" ]] || fail "socat made no PTY pair"
port=$work/host.tty

# MW_PORT: each node's own HTTP port (the runner's; 8080 otherwise, and two
# nodes cannot share it). No MW_ZENOH_LISTEN: nothing listens on the LAN and
# nothing is announced on it.
MW_POSIX_NODE_STATE=$work/unit MW_POSIX_NODE_NODE_ID=$unit MW_POSIX_NODE_DRIVER=sim \
    MW_POSIX_NODE_LOCAL_SERIAL=$work/node.tty MW_ZENOH_ROUTER=$router MW_PORT=$((base + 1)) \
    "$node_bin" >"$work/unit.log" 2>&1 &
pids+=($!)
MW_POSIX_NODE_STATE=$work/process MW_POSIX_NODE_NODE_ID=$process \
    MW_ZENOH_ROUTER=$router MW_PORT=$((base + 2)) \
    "$node_bin" >"$work/process.log" 2>&1 &
pids+=($!)

lan=(--zenoh "$router" --timeout 2000)
for _ in $(seq 100); do
    [[ "$(status_of --port "$port" --timeout 300)" = empty ]] \
        && [[ "$(status_of "${lan[@]}" --node "$process")" = empty ]] \
        && [[ "$(status_of "${lan[@]}" --node "$unit")" = empty ]] && break
    sleep 0.2
done
grep -q "driver sim" "$work/unit.log" || fail "the unit node did not start with the sim driver"
export EMCO_ZENOH=$router

# ------------------------------------------------------------ USB

step "usb: the node says who it is, and nothing is written"
deploy usb "$port"
[[ "$rc" -eq 0 ]] || fail "exit $rc"
expect "node:             $unit"
expect "payload status:   empty"
expect "unclaimed"
expect "control modules:  10 points" "the manifest names the sim driver's points"

step "usb: install the physical payload and its binding; nothing starts"
deploy usb "$port" physical
[[ "$rc" -eq 0 ]] || fail "exit $rc"
expect "installed "
expect "queue: driver point motion" "the binding resolved against the driver"
expect "deployed, NOT started"
[[ "$(status_of --port "$port" --timeout 300)" = stopped ]] || fail "the payload is not 'stopped'"

step "usb: start is refused without the node id, and the node is left as it was"
deploy usb "$port" physical start
[[ "$rc" -ne 0 ]] || fail "start went ahead unconfirmed"
expect "EMCO_DEPLOY_CONFIRM"
out=$(EMCO_DEPLOY_CONFIRM=yes just deploy usb "$port" physical start 2>&1 </dev/null) && fail "start went ahead on 'yes'"
[[ "$(status_of --port "$port" --timeout 300)" = stopped ]] || fail "the payload did not stay 'stopped'"

step "usb: start, confirmed with the node id; the physical model runs on the simulator"
EMCO_DEPLOY_CONFIRM=$unit deploy usb "$port" physical start
[[ "$rc" -eq 0 ]] || fail "exit $rc"
expect "payload started"
expect "payload status:   running"
printf '$ %s --port <pty> monitor --seconds 2\n' "$MWCTL"
out=$("$MWCTL" --port "$port" monitor --seconds 2 2>&1 || true)
printf '%s\n' "$out" | sort | uniq -c | cut -c1-110 | head -n 12
expect "[pub] app/unit/$unit/cm" "the control modules' states are published"
expect "[pub] app/unit/$unit/phase/motion.reference/state" "the phases report"

# ------------------------------------------------------------ trust

step "claim the unit's node over its serial port with a key made here"
"$MWCTL" key new "$work/owner.key" >/dev/null
"$MWCTL" key new "$work/other.key" >/dev/null
out=$(MW_SIGNER=$work/owner.key "$MWCTL" --port "$port" trust claim 2>&1) || { printf '%s\n' "$out"; fail "claim"; }
printf '%s\n' "$out"
expect "claimed: pinned"
out=$("$MWCTL" --port "$port" upload cnc/target/wasm32-unknown-unknown/release/cnc_physical.wasm 2>&1) \
    && fail "a claimed node took an unsigned install"
echo "an unsigned install is now refused: $(tail -n 1 <<<"$out")"

# ------------------------------------------------------------ LAN

step "lan: an install without a signer is refused before anything is sent"
deploy lan "$process" process
[[ "$rc" -ne 0 ]] || fail "went ahead unsigned"
expect "MW_SIGNER"
[[ "$(status_of "${lan[@]}" --node "$process")" = empty ]] || fail "the process node is not 'empty'"

export MW_SIGNER=$work/owner.key

step "lan: the process node says who it is"
deploy lan "$process"
[[ "$rc" -eq 0 ]] || fail "exit $rc"
expect "node:             $process"

step "lan: install and start the process model, signed, through the router"
EMCO_DEPLOY_CONFIRM=$process deploy lan "$process" process start
[[ "$rc" -eq 0 ]] || fail "exit $rc"
expect "signing start for"
expect "payload status:   running"

step "lan: the claimed unit takes a signed install and start off the mesh"
EMCO_DEPLOY_CONFIRM=$unit deploy lan "$unit" physical start
[[ "$rc" -eq 0 ]] || fail "exit $rc"
expect "bound "
expect "payload status:   running"

step "lan: another key is refused by the claimed unit, which keeps running"
MW_SIGNER=$work/other.key EMCO_DEPLOY_CONFIRM=$unit deploy lan "$unit" physical start
[[ "$rc" -ne 0 ]] || fail "the unit took an install signed by a key it did not pin"
[[ "$(status_of "${lan[@]}" --node "$unit")" = running ]] || fail "the unit is not 'running' any more"

step "both payloads' publications, as the router carries them"
printf '$ z_sub -m client -e %s -k "app/**"   (3 s)\n' "$router"
timeout 3 z_sub -m client -e "$router" --no-multicast-scouting -k 'app/**' >"$work/zsub.log" 2>&1 || true
out=$(grep -a -o "Received PUT ('[^']*'" "$work/zsub.log" | sort | uniq -c || true)
printf '%s\n' "$out"
expect "app/unit/$unit/cm" "the physical model's control modules reach Zenoh"
expect "app/proc/$process/state" "the process model's state reaches Zenoh"

status=0
printf '\ndeploy-selftest: %d steps passed (usb on a PTY, lan through zenohd; simulated lathe, nothing real moved)\n' "$n"
