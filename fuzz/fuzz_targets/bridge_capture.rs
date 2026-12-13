//! Fuzz the whole capture path of `emco_bridge_core::Bridge`: bus bytes in
//! either direction, idle gaps, events and status records go through the
//! segmenters, record encoding, COBS and the outbound ring, and the host
//! reads the bytes back in arbitrary pieces.
//!
//! Oracles: no panic; every complete frame the host receives (bytes up to a
//! zero) is valid COBS whose payload fits `MAX_PAYLOAD` and starts with a
//! known record kind. A `Record` built field by field (the fields are
//! public) either encodes to a frame of that shape or to nothing.
#![no_main]
#![forbid(unsafe_code)]

use arbitrary::Arbitrary;
use emco_bridge_core::{cobs, kind, Bridge, Config, Record, MAX_FRAME, MAX_PAYLOAD};
use libfuzzer_sys::fuzz_target;

#[derive(Debug, Arbitrary)]
enum Op {
    Rx { dt: u16, byte: u8, flags: u8 },
    Tx { dt: u16, byte: u8 },
    Idle { dt: u16 },
    Event { code: u8, argument: u32 },
    Status { flags: u8, describe: String },
    Flush,
    Read { max: u8 },
    Raw(RawRecord),
}

#[derive(Debug, Arbitrary)]
struct RawRecord {
    kind: u8,
    len: u8,
    text_len: u8,
    fill: u8,
}

#[derive(Debug, Arbitrary)]
struct Input {
    gap_micros: u16,
    ops: Vec<Op>,
}

fn check_frames(stream: &[u8]) {
    for frame in stream.split(|&b| b == 0).filter(|f| !f.is_empty()) {
        let mut payload = [0u8; MAX_PAYLOAD];
        let n = cobs::decode(frame, &mut payload)
            .unwrap_or_else(|| panic!("host received a frame that is not COBS: {frame:?}"));
        assert!(n >= 5, "record shorter than kind + timestamp");
        assert!(
            [kind::RX, kind::TX, kind::EVENT, kind::STATUS].contains(&payload[0]),
            "unknown record kind {}",
            payload[0]
        );
    }
}

fuzz_target!(|input: Input| {
    let mut bridge: Bridge<1024> = Bridge::new(Config::with_gap(u32::from(input.gap_micros)));
    let mut now = 0u32;
    let mut stream = Vec::new();
    let mut buf = [0u8; 256];
    for op in input.ops.into_iter().take(512) {
        match op {
            Op::Rx { dt, byte, flags } => {
                now = now.wrapping_add(u32::from(dt));
                bridge.on_rx(now, byte, flags);
            }
            Op::Tx { dt, byte } => {
                now = now.wrapping_add(u32::from(dt));
                bridge.on_tx(now, byte);
            }
            Op::Idle { dt } => {
                now = now.wrapping_add(u32::from(dt));
                bridge.on_idle(now);
            }
            Op::Event { code, argument } => bridge.on_event(now, code, argument),
            Op::Status { flags, describe } => bridge.on_status(now, flags, &describe),
            Op::Flush => bridge.flush(now),
            Op::Read { max } => {
                let n = bridge.read(&mut buf[..usize::from(max)]);
                stream.extend_from_slice(&buf[..n]);
            }
            Op::Raw(raw) => {
                let mut record = Record::empty(raw.kind);
                record.len = raw.len;
                record.text_len = raw.text_len;
                record.data.fill(raw.fill);
                record.text.fill(raw.fill);
                let mut frame = [0u8; MAX_FRAME];
                let n = record.encode_frame(&mut frame);
                if n > 0 {
                    assert_eq!(frame[n - 1], 0, "frame not delimited");
                    check_frames(&frame[..n]);
                }
            }
        }
    }
    bridge.flush(now);
    loop {
        let n = bridge.read(&mut buf);
        if n == 0 {
            break;
        }
        stream.extend_from_slice(&buf[..n]);
    }
    // Only complete frames: a read may have stopped mid-frame only if the
    // ring overflowed, and the bridge drops whole records, never parts.
    check_frames(&stream);
});
