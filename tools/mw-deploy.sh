#!/usr/bin/env bash
# Put a lathe payload on a middleware node with mwctl, over a serial port
# (USB) or over the LAN (Zenoh). The root justfile's `deploy` recipe runs
# this; README.md, "Deploying to a node", is the long form.
#
#   mw-deploy.sh usb                              list the serial ports (reads sysfs, sends nothing)
#   mw-deploy.sh usb <port>                       ask that node who it is (info, trust, manifest)
#   mw-deploy.sh usb <port> <payload> [start]     install it; with `start`, also start it
#   mw-deploy.sh lan                              list the nodes on the LAN (mwctl scout)
#   mw-deploy.sh lan <node>                       ask that node who it is
#   mw-deploy.sh lan <node> <payload> [start]     install it; with `start`, also start it
#
#   <payload>   physical   cnc_physical.wasm and its channel binding (the unit's node)
#               process    cnc_process.wasm (the process model's node; no binding)
#   <port>      a serial port mwctl opens: /dev/ttyUSB1, /dev/ttyACM0, or the
#               PTY kd240/scripts/claim.sh opens onto a node's claim link
#   <node>      a node id, 16 hex digits, as `mwctl info` and `scout` print it
#
# A BOARD PLUGGED INTO ANOTHER MACHINE (a microcontroller on the KD240's USB,
# not on this computer's) has no port here, and `usb` with no port will not
# list it. Two ways to reach it, neither run against hardware yet:
#   * through that machine's node or gateway, over the LAN: if it bridges
#     the board (middleware's mw-gateway, MW_GATEWAY_SERIAL) the board
#     answers under its own node id, so
#         EMCO_ZENOH=tcp/<host>:7447 just deploy lan <the board's node id>
#   * by carrying its serial port here over SSH, as kd240/scripts/claim.sh
#     does for a claim link, and naming the PTY as the port:
#         socat pty,raw,echo=0,link=$XDG_RUNTIME_DIR/board.tty \
#               EXEC:'ssh <user>@<host> socat - /dev/ttyACM0\,raw\,echo=0'
#         just deploy usb $XDG_RUNTIME_DIR/board.tty
#     (mwctl on a PTY is what `just check deploy` runs.)
# Either way the node id shown before a start is the far board's: read it.
#
# WITHOUT `start` NOTHING RUNS: the image is stored and, for `physical`, the
# binding recorded. An install replaces a running payload's image, so over a
# serial port the node stops what it was running first; over Zenoh it stages
# beside it. WITH `start` the payload runs, and a physical model on a node
# whose driver has outputs, or a process model assigned such a unit, can
# command motion, the spindle and the turret. So `start` asks for the node's
# id to be typed back, after showing what the node says it is. Without a
# terminal, EMCO_DEPLOY_CONFIRM=<node id> is that answer.
#
# Environment:
#   MWCTL                 the tool [mwctl]; the justfile sets it from its `mwctl` variable
#   MW_SIGNER             mwctl's signer (pkcs11:<LABEL> or a key file), else `signer` in
#                         ~/.config/mwctl/config.toml. Over Zenoh every install and start
#                         is signed; over a serial port only a claimed node needs it.
#   EMCO_ZENOH            lan: the Zenoh endpoint to reach the node through, e.g.
#                         tcp/kd240.local:7448 (the unit's node), :7449 (the process
#                         node), or a router. Without it the endpoint is the one
#                         `mwctl scout` lists for the node.
#   EMCO_ZENOH_TLS_DIR    lan: client certificate, key and CA for a tls/ endpoint
#   EMCO_WASM_DIR         where the payloads are [cnc/target/wasm32-unknown-unknown/release]
#   EMCO_BINDING          the physical payload's binding specs [the PC Turn 50's I/O map]
#   EMCO_DEPLOY_CONFIRM   the node id, to start without a terminal
#   MW_USB_TIMEOUT_MS, MW_NET_TIMEOUT_MS   one request's wait, as middleware's justfile
set -euo pipefail

usage() {
    sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//' >&2
    exit 2
}

die() { printf 'deploy: %s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }

root=$(cd "$(dirname "$0")/.." && pwd)
MWCTL=${MWCTL:-mwctl}
wasm_dir=${EMCO_WASM_DIR:-$root/cnc/target/wasm32-unknown-unknown/release}

# The PC Turn 50's I/O map (cnc_model::IoMap::default; `emco-lathe-node
# binding` prints it, and cnc/node's tests hold the two equal).
default_binding="x_pos=driver:x_pos z_pos=driver:z_pos x_home=driver:x_home z_home=driver:z_home \
spindle_rpm=driver:spindle_rpm spindle_actual=driver:spindle_actual \
turret_station=driver:turret_station turret_ready=driver:turret_ready \
estop=driver:estop motion=driver:motion queue=driver:motion"

[[ $# -ge 1 ]] && [[ $# -le 4 ]] || usage
link=$1 target=${2:-} payload=${3:-} start=${4:-}

case "$link" in usb | lan) ;; *) usage ;; esac
case "$payload" in "" | physical | process) ;; *) die "payload is physical or process, not '$payload'" ;; esac
case "$start" in "" | start) ;; *) die "the last argument is 'start' or nothing, not '$start'" ;; esac
[[ -z "$start" ]] || [[ -n "$payload" ]] || usage

command -v "$MWCTL" >/dev/null 2>&1 \
    || die "no '$MWCTL' on PATH: run inside 'nix develop' (mwctl is built from the pinned middleware), or set MWCTL"

# Runs mwctl, echoing the command first.
mw() {
    printf '+ %s' "$MWCTL" >&2
    printf ' %s' "$@" >&2
    printf '\n' >&2
    "$MWCTL" "$@"
}

# ------------------------------------------------------------ no target: list

if [[ -z "$target" ]]; then
    if [[ "$link" = usb ]]; then
        say "serial ports (nothing is sent to any of them):"
        found=""
        for dev in /sys/class/tty/ttyUSB* /sys/class/tty/ttyACM*; do
            [[ -e "$dev" ]] || continue
            found=yes
            name=${dev##*/}
            usb=$(readlink -f "$dev/device" 2>/dev/null || true)
            desc=""
            # Walk up to the USB device for its product string.
            while [[ -n "$usb" ]] && [[ "$usb" != / ]]; do
                if [[ -r "$usb/product" ]]; then
                    desc="$(cat "$usb/idVendor" 2>/dev/null):$(cat "$usb/idProduct" 2>/dev/null) $(cat "$usb/product")"
                    break
                fi
                usb=$(dirname "$usb")
            done
            say "  /dev/$name   ${desc:-(no USB description)}"
        done
        [[ -n "$found" ]] || say "  none"
        say "then: just deploy usb <port>             (asks the node who it is)"
        say "A port may be the lathe's RS-485 adapter: name only a port you know is a node's."
        say "A board on another machine's USB (the KD240's) is not listed here: see the head of tools/mw-deploy.sh."
        exit 0
    fi
    say "middleware nodes on the LAN (mwctl scout; read only):"
    mw scout --seconds "${EMCO_SCOUT_SECONDS:-2}"
    say "then: just deploy lan <node>             (asks the node who it is)"
    exit 0
fi

# ------------------------------------------------------------ the link

if [[ "$link" = usb ]]; then
    [[ -e "$target" ]] || die "$target: no such port ('just deploy usb' lists them)"
    [[ -c "$target" ]] || die "$target is not a character device, so not a serial port"
    args=(--port "$target" --timeout "${MW_USB_TIMEOUT_MS:-300}")
else
    [[ "$target" =~ ^[0-9a-fA-F]{16}$ ]] \
        || die "'$target' is not a node id (16 hex digits, as 'mwctl info' and 'just deploy lan' print it)"
    target=${target,,}
    endpoint=${EMCO_ZENOH:-}
    if [[ -z "$endpoint" ]]; then
        # The scout table's ADDRESS column for this node's row.
        table=$("$MWCTL" scout --seconds "${EMCO_SCOUT_SECONDS:-2}") \
            || die "mwctl scout failed; set EMCO_ZENOH=tcp/<host>:<port>"
        endpoint=$(awk -v n="$target" '$5 == n && $3 != "-" { split($3, a, ","); print a[1]; exit }' <<<"$table")
        [[ -n "$endpoint" ]] \
            || die "node $target was not scouted with an address of its own; set EMCO_ZENOH=tcp/<host>:<port> (the node's listener or its router)"
    fi
    [[ "$endpoint" =~ ^(tcp|tls)/[^[:space:]]+:[0-9]+$ ]] \
        || die "EMCO_ZENOH must be tcp/<host>:<port> or tls/<host>:<port>, not '$endpoint'"
    args=(--zenoh "$endpoint")
    if [[ -n "${EMCO_ZENOH_TLS_DIR:-}" ]]; then
        args+=(--zenoh-tls-dir "$EMCO_ZENOH_TLS_DIR")
    fi
    args+=(--node "$target" --timeout "${MW_NET_TIMEOUT_MS:-2000}")
fi

# ------------------------------------------------------------ who is it

info=$(mw "${args[@]}" info) || die "the node did not answer 'info' (wrong port or node, or not a middleware node)"
say "$info"
node=$(sed -n 's/^node: *\([0-9a-fA-F]\{16\}\).*/\1/p' <<<"$info" | head -n 1)
node=${node,,}
[[ -n "$node" ]] || die "'info' named no node id"
if [[ "$link" = lan ]] && [[ "$node" != "$target" ]]; then
    die "asked for node $target, but $node answered"
fi

if [[ -z "$payload" ]]; then
    # Read only: what the node is and offers. `trust info` is not served
    # over the mesh (a claim belongs to the serial port).
    if [[ "$link" = usb ]]; then
        mw "${args[@]}" trust info || true
    fi
    mw "${args[@]}" manifest || true
    say "then: just deploy $link $target physical|process           (install, nothing starts)"
    exit 0
fi

# ------------------------------------------------------------ install

image=$wasm_dir/cnc_$payload.wasm
[[ -s "$image" ]] || die "$image is missing: run 'just build'"

if [[ "$link" = lan ]]; then
    "$MWCTL" signer >/dev/null 2>&1 \
        || die "over Zenoh every install and start is signed: set MW_SIGNER (pkcs11:<LABEL> or a key file), see 'mwctl signer'"
fi

# The confirmation comes before anything is written, so a refused start
# leaves the node as it was.
if [[ -n "$start" ]]; then
    say ""
    say "START asked for: node $node will RUN cnc_$payload.wasm."
    say "A physical model on a driver with outputs, or a process model assigned"
    say "such a unit, can command motion, the spindle and the turret."
    answer=${EMCO_DEPLOY_CONFIRM:-}
    if [[ -z "$answer" ]]; then
        [[ -t 0 ]] || die "start needs the node id typed back; there is no terminal, and EMCO_DEPLOY_CONFIRM is not set"
        read -rp "Type the node id ($node) to start it: " answer
    fi
    [[ "${answer,,}" = "$node" ]] || die "not confirmed ('$answer' is not $node): nothing was sent"
fi

mw "${args[@]}" upload "$image"
if [[ "$payload" = physical ]]; then
    read -ra binding <<<"${EMCO_BINDING:-$default_binding}"
    mw "${args[@]}" bind "$image" "${binding[@]}"
fi
if [[ -n "$start" ]]; then
    mw "${args[@]}" start
fi

mw "${args[@]}" info
if [[ -n "$start" ]]; then
    say "deployed and started: cnc_$payload.wasm on node $node"
else
    say "deployed, NOT started: cnc_$payload.wasm on node $node"
    say "to start it: just deploy $link $target $payload start"
fi