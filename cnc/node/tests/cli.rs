//! The binary's own commands, run as a process.

use std::process::Command;

fn node() -> Command {
    Command::new(env!("CARGO_BIN_EXE_emco-lathe-node"))
}

#[test]
fn binding_prints_the_specs_on_one_line() {
    let out = node().arg("binding").output().expect("run");
    assert!(out.status.success());
    let text = String::from_utf8(out.stdout).expect("utf-8");
    assert_eq!(text.trim_end(), emco_lathe_node::binding_specs().join(" "));
    assert_eq!(text.lines().count(), 1);
}

#[test]
fn binding_takes_no_argument() {
    let out = node().args(["binding", "extra"]).output().expect("run");
    assert_eq!(out.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&out.stderr).contains("usage: emco-lathe-node binding"));
}

/// A driver name the binary does not have is refused at start, by name,
/// before anything is opened: the router is never reached.
#[test]
fn an_unknown_driver_is_refused_by_name() {
    let state = std::env::temp_dir().join(format!("emco-lathe-node-test-{}", std::process::id()));
    let out = node()
        .env_clear()
        .env("MW_POSIX_NODE_STATE", &state)
        .env("MW_POSIX_NODE_NODE_ID", "00000000000000a1")
        .env("MW_POSIX_NODE_DRIVER", "linuxcnc")
        .env("MW_ZENOH_ROUTER", "tcp/127.0.0.1:1")
        .output()
        .expect("run");
    let _ = std::fs::remove_dir_all(&state);
    assert!(!out.status.success());
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("linuxcnc"), "{err}");
}
