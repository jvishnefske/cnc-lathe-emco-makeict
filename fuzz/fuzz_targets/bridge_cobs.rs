//! Fuzz the capture bridge's COBS framing (`emco_bridge_core::cobs`).
//!
//! Oracles: any payload encodes without a zero byte, into at most the
//! documented `len + len / 254 + 1` bytes, and decodes back to itself;
//! decoding arbitrary bytes (what a host sees after connecting mid-stream)
//! never panics and never claims more output than the buffer holds.
#![no_main]
#![forbid(unsafe_code)]

use emco_bridge_core::cobs::{decode, encode};
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let bound = data.len() + data.len() / 254 + 1;
    let mut encoded = vec![0u8; bound];
    let n = encode(data, &mut encoded);
    assert!(n > 0 && n <= bound);
    assert!(!encoded[..n].contains(&0), "a zero survived encoding");
    let mut decoded = vec![0u8; data.len()];
    let m = decode(&encoded[..n], &mut decoded).expect("decode refused an encoded frame");
    assert_eq!(&decoded[..m], data);

    // Too small an output buffer is refused, not a panic.
    assert_eq!(encode(data, &mut encoded[..bound - 1]), 0);

    let mut out = vec![0u8; data.len()];
    if let Some(m) = decode(data, &mut out) {
        assert!(m <= out.len());
    }
});
