#!/usr/bin/env bash
# The gate: formatting, clippy with warnings as errors, and the tests, for
# everything in the repository that builds on middleware or is deployed
# with it. `just check [part]` runs this; CI runs the same parts
# (.github/workflows/middleware.yml), so what a person runs before pushing
# and what CI holds are one script.
#
#   tools/check.sh [all | <part>...]
#
#   pin        one middleware commit everywhere (tools/check-middleware-pin.sh)
#   scripts    shellcheck on the scripts here, and mw-deploy.sh against a
#              stand-in mwctl (tools/test-mw-deploy.sh)
#   cnc        cnc/: the models, the payloads (host and wasm32), the
#              simulator, the lathe node, the host-in-the-loop tests
#   kd240      kd240/: the service and its mesh transport
#   fleet      kd240/fleet: proto, server, agent, CLI
#   web        kd240/web: the screen's rules and the egui app (host and wasm32)
#   sender     sender/core: the G-code core the process payload builds on
#   firmware   firmware/check.sh: the RS-485 bridge, both variants, and the decoder
#   deploy     `just build`, then tools/deploy-selftest.sh: both deploy paths
#              against two local nodes and the simulated lathe
#
# `all` is every part, in that order. Nothing here touches a board, a
# serial port that is not a PTY of its own, or the LAN.
set -euo pipefail

cd "$(dirname "$0")/.."

parts=(pin scripts cnc kd240 fleet web sender firmware deploy)
step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

# fmt, clippy and tests for the Cargo workspace (or package) in a directory.
# Further arguments: extra clippy invocations, each one quoted string of
# arguments (a wasm32 target, a feature set).
rust() {
    local dir=$1 fmt=$2
    shift 2
    if [[ "$fmt" = fmt ]]; then
        step "$dir: rustfmt"
        (cd "$dir" && cargo fmt --all -- --check)
    fi
    step "$dir: clippy, warnings as errors"
    (cd "$dir" && cargo clippy --workspace --all-targets -- -D warnings)
    local extra
    for extra in "$@"; do
        step "$dir: clippy $extra"
        # shellcheck disable=SC2086  # a list of arguments, split on purpose
        (cd "$dir" && cargo clippy $extra -- -D warnings)
    done
    step "$dir: tests"
    (cd "$dir" && cargo test --workspace)
}

run() {
    case "$1" in
        pin)
            step "middleware: one commit everywhere"
            tools/check-middleware-pin.sh
            ;;
        scripts)
            step "scripts: shellcheck"
            shellcheck tools/check.sh tools/check-middleware-pin.sh tools/mw-deploy.sh \
                tools/test-mw-deploy.sh tools/deploy-selftest.sh
            echo "ok"
            step "scripts: mw-deploy.sh against a stand-in mwctl"
            tools/test-mw-deploy.sh
            ;;
        cnc)
            rust cnc fmt \
                "-p cnc-physical --target wasm32-unknown-unknown" \
                "-p cnc-process --target wasm32-unknown-unknown"
            ;;
        kd240) rust kd240 fmt ;;
        fleet) rust kd240/fleet fmt ;;
        web) rust kd240/web fmt "-p emco-egui --target wasm32-unknown-unknown" ;;
        # No rustfmt: sender/core has never been through it (.githooks/pre-commit
        # says why that is its own change), and it is not middleware's code.
        sender) rust sender/core nofmt ;;
        firmware)
            step "firmware/check.sh"
            ./firmware/check.sh
            ;;
        deploy)
            step "just build"
            just build
            step "tools/deploy-selftest.sh"
            tools/deploy-selftest.sh
            ;;
        *)
            echo "check: unknown part '$1' (all ${parts[*]})" >&2
            exit 2
            ;;
    esac
}

[[ $# -gt 0 ]] || set -- all
for part in "$@"; do
    if [[ "$part" = all ]]; then
        for p in "${parts[@]}"; do run "$p"; done
    else
        run "$part"
    fi
done
printf '\n\033[1mcheck: ok (%s)\033[0m\n' "$*"
