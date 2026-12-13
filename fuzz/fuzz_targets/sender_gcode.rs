//! Fuzz the sender's G-code front end: `gcode::lex_line` on every line and
//! `gcode::Program::parse` (lexing plus backplot interpretation) on the whole
//! text. Programs come from files an operator opens, so this must never
//! panic (`Program::parse` documents that it does not).
//!
//! Oracle beyond that: a block's `clean` text (comments removed, whitespace
//! collapsed; the block-skip `/` is not part of it, it is the sender's
//! decision whether to send the block) lexes back to the same words.
#![no_main]
#![forbid(unsafe_code)]

use emco_sender_core::gcode::{lex_line, Block, Program};
use libfuzzer_sys::fuzz_target;

fn words(b: &Block) -> Vec<(char, u64)> {
    b.words
        .iter()
        .map(|w| (w.letter, w.value.to_bits()))
        .collect()
}

fuzz_target!(|data: &[u8]| {
    let Ok(text) = core::str::from_utf8(data) else {
        return;
    };
    let program = Program::parse(text);
    assert_eq!(program.lines.len(), text.lines().count());

    for (i, line) in text.lines().enumerate().take(64) {
        let mut diags = Vec::new();
        let Some(block) = lex_line(line, i as u32, &mut diags) else {
            continue;
        };
        if block.words.is_empty() {
            // A bare `/` line: nothing to send, so `clean` is empty.
            assert!(block.block_skip && block.clean.is_empty());
            continue;
        }
        let mut again_diags = Vec::new();
        let again = lex_line(&block.clean, i as u32, &mut again_diags)
            .unwrap_or_else(|| panic!("clean text {:?} of {line:?} lexes to nothing", block.clean));
        assert_eq!(
            words(&block),
            words(&again),
            "clean text {:?} of {line:?}",
            block.clean
        );
        assert!(!again.block_skip);
    }
});
