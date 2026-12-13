# The lathe on middleware: build its payloads, check them, and put them on a
# node with mwctl. README.md, "Deploying to a node", is the long form.
#
#   just build                                the two payloads (wasm32) and emco-lathe-node
#   just check [part]                         fmt, clippy -D warnings, tests (tools/check.sh lists the parts)
#   just deploy usb [port] [payload] [start]  over a serial port (a USB cable, a claim link)
#   just deploy lan [node] [payload] [start]  over the LAN (Zenoh), signed
#
# Run them inside `nix develop` (or as `nix develop -c just …`): the shell
# has the Rust toolchain, just, and mwctl built from the middleware commit
# this repository pins (flake.nix, nix/mwctl.nix).
#
# The KD240's card image and system updates are another justfile,
# kd240/justfile (image, flash, deploy the NixOS system over SSH).

set positional-arguments

# The tool every deploy runs, named once. Today it is middleware's mwctl.
# When middleware's single binary `mw` lands (it keeps answering to the name
# mwctl), this is the line that changes; MWCTL in the environment overrides
# it for one run (a build of your own, a wrapper).
mwctl := env("MWCTL", "mwctl")

[private]
default:
    @just --list --unsorted

[doc("Build the lathe's payloads (cnc_physical.wasm, cnc_process.wasm) and emco-lathe-node, the node with the simulated lathe")]
build:
    cd cnc && cargo build --release --target wasm32-unknown-unknown -p cnc-physical
    cd cnc && cargo build --release --target wasm32-unknown-unknown -p cnc-process
    cd cnc && cargo build --release -p emco-lathe-node

[doc("Format, clippy -D warnings and tests: just check [all|pin|scripts|cnc|kd240|fleet|web|sender|firmware|deploy]...")]
[no-exit-message]
check *parts:
    @MWCTL='{{mwctl}}' tools/check.sh "$@"

# No target lists (serial ports from sysfs; LAN nodes by `mwctl scout`); a
# target alone asks the node who it is; a payload installs it and starts
# nothing. `start` also starts it, and asks for the node's id to be typed
# back first: a started payload can command motion on a node whose driver
# has outputs (tools/mw-deploy.sh has every detail and variable).
[doc("Put a payload on a node with mwctl: just deploy usb [port] [physical|process] [start] | just deploy lan [node] [physical|process] [start]. Without `start` nothing runs; `start` asks for the node id back (it can command motion)")]
[no-exit-message]
deploy link *args:
    @MWCTL='{{mwctl}}' tools/mw-deploy.sh "$@"

# Needs nightly and cargo-fuzz (fuzz/README.md); fuzz/ is its own Cargo
# workspace, so cargo-fuzz is pointed at it with --fuzz-dir.
[doc("Fuzz every target for FUZZ_SECONDS each (default 60): just fuzz [target]...")]
fuzz *targets:
    #!/usr/bin/env bash
    set -euo pipefail
    cd fuzz
    secs="${FUZZ_SECONDS:-60}"
    targets=("$@")
    if [ ${#targets[@]} -eq 0 ]; then mapfile -t targets < <(cargo fuzz list --fuzz-dir .); fi
    for t in "${targets[@]}"; do
        args=(-max_total_time="$secs")
        if [ -f "$t.dict" ]; then args+=(-dict="$t.dict"); fi
        cargo fuzz run --fuzz-dir . "$t" -- "${args[@]}"
    done
