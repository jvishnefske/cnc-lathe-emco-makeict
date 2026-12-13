//! Fuzz the lathe unit's wire decoders in `cnc_model` (`wire`, `proc`,
//! `limits`): every body here arrives from another node over the mesh.
//!
//! The first byte picks the decoder. Oracles: no panic, and every accepted
//! body survives a round trip through its encoder (byte-exact where the
//! format is canonical; `ProcState`'s message is decoded lossily from
//! UTF-8, so it is compared decoded).
#![no_main]
#![forbid(unsafe_code)]

use cnc_model::limits::Limits;
use cnc_model::proc::{node_hex, parse_node, Cmd, ProcState};
use cnc_model::wire::{decode_cm, decode_segments, encode_cm, encode_segments, CmState};
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let Some((&selector, body)) = data.split_first() else {
        return;
    };
    match selector % 7 {
        0 => {
            if let Some(batch) = decode_segments(body) {
                let segments: Vec<_> = batch.segments().collect();
                assert_eq!(segments.len(), batch.len());
                let again = encode_segments(&segments, batch.last).expect("a decoded batch fits");
                assert_eq!(again, body);
            }
        }
        1 => {
            if let Some((index, state)) = decode_cm(body) {
                let mut out = [0u8; 1 + CmState::MAX_LEN];
                let n = encode_cm(index, &state, &mut out).expect("a decoded index is valid");
                assert_eq!(&out[..n], body);
            }
        }
        2 => {
            if let Some(state) = CmState::decode(body) {
                let mut out = [0u8; CmState::MAX_LEN];
                let n = state.encode(&mut out);
                assert_eq!(&out[..n], body);
            }
        }
        3 => {
            if let Some(cmd) = Cmd::decode(body) {
                assert_eq!(cmd.encode(), body);
            }
        }
        4 => {
            if let Some(state) = ProcState::decode(body) {
                let again = ProcState::decode(&state.encode()).expect("re-encoded state decodes");
                assert_eq!(again, state);
            }
        }
        5 => {
            if let Some(limits) = Limits::decode_info(body) {
                assert_eq!(limits.encode()[..], body[..]);
            }
        }
        _ => {
            if let Ok(text) = core::str::from_utf8(body) {
                if let Some(node) = parse_node(text) {
                    assert_eq!(node_hex(node), text.trim().to_ascii_lowercase());
                }
            }
        }
    }
});
