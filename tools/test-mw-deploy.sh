#!/usr/bin/env bash
# tools/mw-deploy.sh's own decisions, against a stand-in mwctl that records
# what it was asked and sends nothing anywhere: which requests go out, in
# which order, and above all when NONE may (a start that was not confirmed,
# an unsigned install over Zenoh, a node that is not the one named).
#
#   tools/test-mw-deploy.sh
#
# The real mwctl against a real node is tools/deploy-selftest.sh.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
deploy=$here/mw-deploy.sh
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

pass=0 fail=0
ok() { pass=$((pass + 1)); printf 'ok    %s\n' "$1"; }
bad() { fail=$((fail + 1)); printf 'FAIL  %s\n' "$1"; [[ -z "${2:-}" ]] || printf '      %s\n' "$2"; }

# The stand-in: appends its arguments to $FAKE_LOG, one call per line, and
# answers `info` as a node with id $FAKE_NODE; `signer` succeeds only when
# MW_SIGNER is set, as mwctl's does.
cat >"$work/mwctl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_LOG"
case " $* " in
    *" signer "*) [[ -n "${MW_SIGNER:-}" ]] || exit 1; echo "signer: $MW_SIGNER" ;;
    *" scout "*)
        echo "KIND    ZENOH ID  ADDRESS                VIA     NODE              CHIP          FIRMWARE / PAYLOAD"
        echo "peer    aa11      tcp/192.0.2.7:7448     direct  00000000000000a1  linux-aarch64 26.11.21 / empty"
        echo "client  bb22      -                      aa11    00000000000000b2  rt1050        0.6 / running" ;;
    *" info "*)
        [[ -z "${FAKE_SILENT:-}" ]] || { echo "mwctl: timed out" >&2; exit 3; }
        printf 'chip:             linux-aarch64\nnode:             %s\npayload status:   empty\n' "$FAKE_NODE" ;;
    *" upload "*) [[ -z "${FAKE_REFUSE_UPLOAD:-}" ]] || { echo "mwctl: Denied" >&2; exit 4; } ;;
esac
EOF
chmod +x "$work/mwctl"

mkdir -p "$work/wasm"
printf 'x' >"$work/wasm/cnc_physical.wasm"
printf 'x' >"$work/wasm/cnc_process.wasm"

# A character device that is not a serial port to anything: the stand-in
# never opens it.
port=/dev/null
node=00000000000000a1

# run <name> <expected status> <env...> -- <args...>: runs the script with a
# fresh log; leaves its output in $out and the calls in $log.
run() {
    local name=$1 want=$2
    shift 2
    local envs=()
    while [[ "$1" != -- ]]; do envs+=("$1"); shift; done
    shift
    log=$work/log
    : >"$log"
    set +e
    out=$(env -u MW_SIGNER -u EMCO_ZENOH -u EMCO_DEPLOY_CONFIRM -u EMCO_BINDING -u EMCO_ZENOH_TLS_DIR \
        MWCTL="$work/mwctl" FAKE_LOG="$log" FAKE_NODE="$node" EMCO_WASM_DIR="$work/wasm" \
        "${envs[@]}" "$deploy" "$@" 2>&1 </dev/null)
    rc=$?
    set -e
    if [[ "$rc" -eq "$want" ]]; then ok "$name (exit $rc)"; else bad "$name: exit $rc, wanted $want" "$out"; fi
}

# has <name> <pattern>: a logged call matches; hasnt: none does.
has() { if grep -qE -- "$2" "$log"; then ok "$1"; else bad "$1" "calls: $(tr '\n' '|' <"$log")"; fi; }
hasnt() { if grep -qE -- "$2" "$log"; then bad "$1" "calls: $(tr '\n' '|' <"$log")"; else ok "$1"; fi; }
says() { if grep -qF -- "$2" <<<"$out"; then ok "$1"; else bad "$1" "$out"; fi; }
calls() { if [[ "$(wc -l <"$log")" -eq "$2" ]]; then ok "$1"; else bad "$1: $(wc -l <"$log") calls, wanted $2" "$(cat "$log")"; fi; }

# ---- usage
run "no argument is a usage error" 2 -- 
run "an unknown link is a usage error" 2 -- can
run "an unknown payload is refused" 1 -- usb "$port" firmware
calls "and nothing is asked" 0
run "start with no payload is a usage error" 2 -- usb "$port" "" start
run "a word other than start is refused" 1 -- usb "$port" physical now
calls "and nothing is asked" 0

# ---- usb
run "usb with no port lists and sends nothing" 0 -- usb
calls "no mwctl call at all" 0
run "a port that does not exist is refused" 1 -- usb "$work/absent"
run "a regular file is not a port" 1 -- usb "$work/mwctl"
calls "and nothing is asked" 0

run "usb <port> asks who it is" 0 -- usb "$port"
has "info over the port" "^--port $port --timeout 300 info$"
has "trust info over the port" "trust info$"
has "the manifest" "manifest$"
hasnt "no upload" " upload "
hasnt "no start" " start$"

run "usb physical installs without starting" 0 -- usb "$port" physical
has "upload of the physical image" "^--port $port --timeout 300 upload $work/wasm/cnc_physical.wasm$"
has "bind with the 11 channels" "bind $work/wasm/cnc_physical.wasm x_pos=driver:x_pos .* queue=driver:motion$"
hasnt "no start request" " start$"
says "says it was not started" "deployed, NOT started"

run "usb process has no binding" 0 -- usb "$port" process
has "upload of the process image" "upload $work/wasm/cnc_process.wasm$"
hasnt "no bind" " bind "
hasnt "no start request" " start$"

run "EMCO_BINDING replaces the binding" 0 EMCO_BINDING="x_pos=driver:enc0 estop=driver:di3" -- usb "$port" physical
has "the given specs" "bind $work/wasm/cnc_physical.wasm x_pos=driver:enc0 estop=driver:di3$"

run "a missing image is refused before any write" 1 EMCO_WASM_DIR="$work/none" -- usb "$port" physical
hasnt "no upload" " upload "
says "names just build" "just build"

# ---- start needs the node id
run "start without a terminal or a confirmation is refused" 1 -- usb "$port" physical start
hasnt "nothing was uploaded" " upload "
hasnt "nothing was bound" " bind "
hasnt "nothing was started" " start$"
run "start with another node's id is refused" 1 EMCO_DEPLOY_CONFIRM=00000000000000ff -- usb "$port" physical start
hasnt "nothing was uploaded" " upload "
hasnt "nothing was started" " start$"
run "start with yes is refused" 1 EMCO_DEPLOY_CONFIRM=yes -- usb "$port" physical start
hasnt "nothing was started" " start$"
run "start with the node's id goes ahead" 0 EMCO_DEPLOY_CONFIRM=$node -- usb "$port" physical start
has "upload" " upload "
has "bind" " bind "
has "start, last of the three" "^--port $port --timeout 300 start$"
says "says it was started" "deployed and started"
if [[ "$(grep -nE ' (upload|bind) |start$' "$log" | cut -d: -f1 | tr '\n' ' ')" = "2 3 4 " ]]; then
    ok "info, upload, bind, start, in that order"
else
    bad "order" "$(cat "$log")"
fi
run "the id may be typed in capitals" 0 EMCO_DEPLOY_CONFIRM=00000000000000A1 -- usb "$port" process start
has "start" " start$"

run "a refused upload stops the run" 4 FAKE_REFUSE_UPLOAD=1 EMCO_DEPLOY_CONFIRM=$node -- usb "$port" physical start
hasnt "no bind after it" " bind "
hasnt "no start after it" " start$"

run "a port that does not answer info is left alone" 1 FAKE_SILENT=1 EMCO_DEPLOY_CONFIRM=$node -- usb "$port" physical start
hasnt "no upload" " upload "
hasnt "no start" " start$"

# ---- lan
run "lan with no node scouts" 0 -- lan
has "scout" "^scout --seconds"
calls "and only scouts" 1
run "a node id must be 16 hex digits" 1 -- lan kd240.local
calls "and nothing is asked" 0

run "lan <node> finds its address by scouting" 0 -- lan $node
has "info through the scouted address" "^--zenoh tcp/192.0.2.7:7448 --node $node --timeout 2000 info$"
hasnt "trust info is not asked over the mesh" "trust info"
run "a node scouted with no address of its own needs EMCO_ZENOH" 1 -- lan 00000000000000b2
hasnt "no request to it" "--node 00000000000000b2"
run "a node that was not scouted needs EMCO_ZENOH" 1 -- lan 00000000000000c3
run "EMCO_ZENOH names the endpoint, and nothing is scouted" 0 EMCO_ZENOH=tcp/kd240.local:7448 -- lan $node
has "info through it" "^--zenoh tcp/kd240.local:7448 --node $node --timeout 2000 info$"
hasnt "no scout" "scout"
run "an endpoint that is not tcp/ or tls/ is refused" 1 EMCO_ZENOH=kd240.local:7448 -- lan $node
calls "and nothing is asked" 0
run "the TLS directory goes to mwctl" 0 EMCO_ZENOH=tls/mesh.example.com:443 EMCO_ZENOH_TLS_DIR=/tls -- lan $node
has "--zenoh-tls-dir" "^--zenoh tls/mesh.example.com:443 --zenoh-tls-dir /tls --node $node "

run "another node answering is refused" 1 EMCO_ZENOH=tcp/h:1 MW_SIGNER=/k -- lan 00000000000000c3 physical
hasnt "no upload to it" " upload "

run "lan install without a signer is refused" 1 EMCO_ZENOH=tcp/h:1 -- lan $node physical
hasnt "no upload" " upload "
says "names MW_SIGNER" "MW_SIGNER"
run "lan install with a signer goes ahead, not started" 0 EMCO_ZENOH=tcp/h:1 MW_SIGNER=/k -- lan $node physical
has "upload over Zenoh" "^--zenoh tcp/h:1 --node $node --timeout 2000 upload "
has "bind over Zenoh" "^--zenoh tcp/h:1 --node $node --timeout 2000 bind "
hasnt "no start" " start$"
run "lan start needs the node id too" 1 EMCO_ZENOH=tcp/h:1 MW_SIGNER=/k -- lan $node process start
hasnt "no upload" " upload "
run "lan start, confirmed" 0 EMCO_ZENOH=tcp/h:1 MW_SIGNER=/k EMCO_DEPLOY_CONFIRM=$node -- lan $node process start
has "start over Zenoh" "^--zenoh tcp/h:1 --node $node --timeout 2000 start$"

# ---- the tool's name
run "a tool that is not there is named" 1 MWCTL=mwctl-not-installed -- usb "$port"
says "says how to get it" "nix develop"

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[[ "$fail" -eq 0 ]]
