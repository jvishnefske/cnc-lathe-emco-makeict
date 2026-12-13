//! Fuzz `emco_rules::preflight`, the operator screen's program check (a
//! port of the qtvcp screen's Python rules, with its own Python string
//! helpers), on arbitrary program text for every belt.
//!
//! Oracles: no panic; every finding points at a line of the program
//! (1-based, as `py::splitlines` counts them; 0 is not used, and an empty
//! program's findings point at line 1).
#![no_main]
#![forbid(unsafe_code)]

use emco_rules::{preflight, Belt, Machine};
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let Some((&selector, rest)) = data.split_first() else {
        return;
    };
    let Ok(text) = core::str::from_utf8(rest) else {
        return;
    };
    let machine = Machine::pc_turn_50(selector & 0x80 != 0);
    let belt = Belt::all()[usize::from(selector % 3)];
    let lines = emco_rules::py::splitlines(text).len().max(1);
    for finding in preflight(text, belt, &machine) {
        assert!(
            (1..=lines).contains(&finding.line),
            "finding on line {} of {lines}: {}",
            finding.line,
            finding.message
        );
    }
    let _ = emco_rules::program_hash(text);
});
