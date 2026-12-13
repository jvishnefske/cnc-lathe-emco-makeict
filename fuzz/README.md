# Fuzzing

libFuzzer targets (via [cargo-fuzz](https://github.com/rust-fuzz/cargo-fuzz)) for the
parsers and decoders that read operator files, serial bytes from the lathe, and messages
off the network.

| Target | Entry point | Oracles |
| --- | --- | --- |
| `sender_gcode` | `emco_sender_core::gcode::Program::parse`, `lex_line` | no panic; one parsed line per source line; a block's `clean` text lexes back to the same words |
| `sender_dialect` | `emco_sender_core::dialect` `feed_rx` for `PlainGcode` and `EmcoStub` | no panic; events and `wants_next_block` do not depend on how the RX bytes are split into reads |
| `bridge_cobs` | `emco_bridge_core::cobs::{encode, decode}` | encode -> decode round trip; encoded length bound; short buffers refused; arbitrary input decodes or is refused, never panics |
| `bridge_capture` | `emco_bridge_core::Bridge` driven by arbitrary RX/TX/idle/status operations | no panic; every frame read out is valid COBS with a known record kind |
| `model_wire` | `cnc_model` `wire::decode_segments`/`decode_cm`/`CmState::decode`, `proc::Cmd::decode`/`ProcState::decode`/`parse_node`, `limits::Limits::decode_info` | no panic; every accepted message re-encodes and decodes to the same value |
| `rules_preflight` | `emco_rules::preflight` (every belt, both machine options), `program_hash` | no panic; findings point at a line of the program |
| `fleet_proto` | `emco_fleet_proto` `PublicKey::parse`, `SecretKey::parse`, `TokenHash::parse`, `bootstate` decode, `Envelope` verification | no panic; key, token and boot-state text round trips; an arbitrary envelope never verifies against a fixed trusted key |

There is no top-level Cargo workspace, so `fuzz/` is its own workspace (on nightly, via
`fuzz/rust-toolchain.toml`) that depends on the crates by path, and cargo-fuzz is told
where it is with `--fuzz-dir .`. `kd240`'s `parmrk::Unmark` is not fuzzed: the `kd240`
crate builds the whole Zenoh middleware stack, and `Unmark` is a three-state byte machine
with no indexing.

## Run locally

```bash
rustup toolchain install nightly --profile minimal
cargo install cargo-fuzz --locked
just fuzz                                  # every target, FUZZ_SECONDS (default 60) each
cd fuzz && cargo fuzz run --fuzz-dir . sender_gcode -- -max_total_time=60 -dict=sender_gcode.dict
```

A crash is written to `fuzz/artifacts/<target>/`; reproduce it with
`cargo fuzz run --fuzz-dir . <target> artifacts/<target>/<file>` (from `fuzz/`), fix the
library code, and add the input as a unit test next to the code it broke.

## Corpus and dictionaries

`corpus/<target>/seed-*` are checked-in seeds: the two programs in `gcode/`, and hand-made
serial traffic, wire messages, keys and boot-state files. Everything else the fuzzer adds
is ignored by git. `<target>.dict` files hold G-code tokens for the text targets.

## CI

`.github/workflows/fuzz.yml` runs every target for 60 s on pull requests and pushes to
`main`, for 10 minutes daily (with corpus minimization), and on demand
(`workflow_dispatch`, seconds per target as input). The corpus is kept in the Actions cache
so scheduled runs build on each other; crashes are uploaded as the `fuzz-artifacts-<target>`
artifact.
