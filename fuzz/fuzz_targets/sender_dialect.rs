//! Fuzz `Dialect::feed_rx` for both dialects (`PlainGcode`, `EmcoStub`):
//! whatever the machine's serial line sends is untrusted.
//!
//! Oracle: split invariance. Feeding the received bytes in arbitrary chunks
//! yields the same events and the same flow-control state as feeding them in
//! one piece.
#![no_main]
#![forbid(unsafe_code)]

use arbitrary::Arbitrary;
use emco_sender_core::dialect::{Dialect, DialectEvent, EmcoStub, PlainGcode};
use libfuzzer_sys::fuzz_target;

#[derive(Debug, Arbitrary)]
struct Input {
    emco: bool,
    /// Blocks sent before the bytes arrive (outstanding acks).
    sent: u8,
    cts: bool,
    splits: Vec<u8>,
    rx: Vec<u8>,
}

fn dialect(input: &Input) -> Box<dyn Dialect> {
    let mut d: Box<dyn Dialect> = if input.emco {
        Box::new(EmcoStub::new())
    } else {
        Box::new(PlainGcode::new())
    };
    for _ in 0..input.sent % 8 {
        d.note_block_sent();
    }
    d.set_cts(input.cts);
    d
}

fn feed(input: &Input, splits: &[u8]) -> (Vec<DialectEvent>, bool) {
    let mut d = dialect(input);
    let mut events = Vec::new();
    let mut rest = &input.rx[..];
    let mut i = 0;
    while !rest.is_empty() {
        let want = match splits {
            [] => rest.len(),
            s => usize::from(s[i % s.len()]).max(1),
        };
        let (chunk, tail) = rest.split_at(want.min(rest.len()));
        events.extend(d.feed_rx(chunk));
        rest = tail;
        i += 1;
    }
    (events, d.wants_next_block())
}

fuzz_target!(|input: Input| {
    assert_eq!(
        feed(&input, &[]),
        feed(&input, &input.splits),
        "chunking changed what the dialect saw"
    );
});
