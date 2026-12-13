//! Fuzz the fleet protocol's parsers (`emco_fleet_proto`): key files,
//! tokens, the A/B boot-state sector the agent reads at boot, order
//! envelopes from the server, and the process payload's state bytes.
//!
//! The first byte picks the parser. Oracles: no panic; a parsed key or
//! token prints back to text that parses to the same value; a boot state
//! (the fuzz input is given a valid CRC so decoding gets past it) survives
//! `encode` -> `decode`; an envelope that is not signed by the trusted key
//! never verifies.
#![no_main]
#![forbid(unsafe_code)]

use emco_fleet_proto::bootstate::{self, SECTOR};
use emco_fleet_proto::keys::{Envelope, PublicKey, SecretKey};
use emco_fleet_proto::policy::run_state_from_process;
use emco_fleet_proto::token::TokenHash;
use libfuzzer_sys::fuzz_target;

/// A fixed signing key (32 bytes of 7s), so "verifies" has one meaning.
const TRUSTED: &str = "fleet:BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=";

fn boot_sector(body: &[u8]) -> [u8; SECTOR] {
    let mut sector = [0u8; SECTOR];
    let n = body.len().min(SECTOR - 4);
    sector[4..4 + n].copy_from_slice(&body[..n]);
    let crc = bootstate::crc32(&sector[4..]);
    sector[..4].copy_from_slice(&crc.to_be_bytes());
    sector
}

fuzz_target!(|data: &[u8]| {
    let Some((&selector, body)) = data.split_first() else {
        return;
    };
    let text = core::str::from_utf8(body).ok();
    match selector % 6 {
        0 => {
            let Some(text) = text else { return };
            if let Ok(key) = PublicKey::parse(text) {
                let again = PublicKey::parse(&key.to_text()).expect("printed key parses");
                assert_eq!(again, key);
            }
        }
        1 => {
            let Some(text) = text else { return };
            if let Ok(key) = SecretKey::parse(text) {
                let again = SecretKey::parse(&key.to_text()).expect("printed key parses");
                assert_eq!(again.public(), key.public());
            }
        }
        2 => {
            let Some(text) = text else { return };
            if let Ok(hash) = TokenHash::parse(text) {
                let printed = hash.to_text();
                assert_eq!(TokenHash::parse(&printed).map(|h| h.to_text()), Ok(printed));
            }
        }
        3 => {
            if let Ok(state) = bootstate::decode(&boot_sector(body)) {
                let again = bootstate::decode(&bootstate::encode(&state))
                    .expect("an encoded boot state decodes");
                assert_eq!(again, state);
            }
        }
        4 => {
            let Some(text) = text else { return };
            if let Ok(envelope) = serde_json::from_str::<Envelope>(text) {
                let trusted = SecretKey::parse(TRUSTED).expect("fixed key").public();
                let _ = envelope.unverified_order();
                assert!(
                    envelope.verify(&[trusted]).is_err(),
                    "forged envelope verified"
                );
            }
        }
        _ => {
            let _ = run_state_from_process(body);
        }
    }
});
