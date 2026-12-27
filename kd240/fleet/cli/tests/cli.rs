//! The `emco-fleet` binary end to end against the real fleet server, in
//! process on 127.0.0.1: make a software key and a device token, publish a
//! signed manifest for a bundle directory (its files uploaded first, once),
//! queue and cancel signed commands, read the devices back as text and as
//! JSON, and print an envelope instead of sending it. Device text the board
//! reports is shown escaped, never as terminal control. What must fail does:
//! a missing server or token, a bundle whose file does not match its
//! `bundle.json`, a stage without a bundle, a bad device id, a refused
//! admin token, and a key file that already exists.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::{Command, Output};

use emco_fleet_proto::bundle::{Bundle, BundleFile, FILES, FORMAT};
use emco_fleet_proto::keys::hex;
use emco_fleet_proto::msg::{
    ActionResult, DeviceDetail, DeviceSummary, Outcome, PollRequest, Slots, Telemetry, Temp,
};
use emco_fleet_proto::token::TokenHash;
use emco_fleet_server::{router, App, Config};
use sha2::{Digest, Sha256};

const ADMIN: &str = "admin-token-for-tests";
const DEVICE_TOKEN: &str = "device-token-for-tests";
const VERSION: &str = "/nix/store/0123456789abcdfghijklmnpqrsvwxyz-nixos-system-kd240-25.11";

/// The server on its own thread and runtime, as the agent's tests run it.
fn serve(cfg: Config) -> SocketAddr {
    let app = App::open(cfg).expect("server config");
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async move {
            let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            tx.send(l.local_addr().unwrap()).unwrap();
            axum::serve(l, router(app)).await.unwrap();
        });
    });
    rx.recv().unwrap()
}

struct Rig {
    dir: tempfile::TempDir,
    server: String,
}

impl Rig {
    /// A server with one admin token that knows device kd240.
    fn new() -> Rig {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("admin"), format!("# admins\n{ADMIN}\n")).unwrap();
        std::fs::write(
            dir.path().join("devices"),
            format!("kd240 {}\n", TokenHash::of(DEVICE_TOKEN).to_text()),
        )
        .unwrap();
        std::fs::write(dir.path().join("admin-token"), format!("{ADMIN}\n")).unwrap();
        std::fs::write(dir.path().join("wrong-token"), "not-the-admin\n").unwrap();
        let addr = serve(Config {
            listen: String::new(),
            data_dir: dir.path().join("data"),
            admin_token_file: dir.path().join("admin"),
            device_tokens_file: dir.path().join("devices"),
            trusted_keys_file: None,
            history: 10,
            history_every_s: 0,
            max_pending: 4,
        });
        Rig {
            dir,
            server: format!("http://{addr}/"),
        }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    /// `emco-fleet ARGS`, with no FLEET_* settings from the environment.
    fn fleet(&self, args: &[&str]) -> Output {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_emco-fleet"));
        for (k, _) in std::env::vars() {
            if k.starts_with("FLEET_") || k.starts_with("PKCS11_") {
                cmd.env_remove(k);
            }
        }
        cmd.args(args)
            .current_dir(self.dir.path())
            .output()
            .unwrap()
    }

    /// The remote and key arguments every server command needs.
    fn remote<'a>(&'a self, key: &'a str, token: &'a str) -> Vec<&'a str> {
        vec![
            "--server",
            &self.server,
            "--admin-token-file",
            token,
            "--key",
            key,
        ]
    }

    /// A bundle directory as `nix build .#kd240-bundle` makes it.
    fn bundle(&self, name: &str) -> PathBuf {
        let dir = self.path(name);
        std::fs::create_dir(&dir).unwrap();
        let files = FILES
            .iter()
            .map(|f| {
                let data = format!("{f} of {name}\n").into_bytes();
                std::fs::write(dir.join(f), &data).unwrap();
                BundleFile {
                    name: f.to_string(),
                    size: data.len() as u64,
                    sha256: hex(&Sha256::digest(&data)),
                }
            })
            .collect();
        let bundle = Bundle {
            format: FORMAT.into(),
            class: "kd240".into(),
            version: VERSION.into(),
            created: 1,
            files,
        };
        std::fs::write(
            dir.join("bundle.json"),
            serde_json::to_string(&bundle).unwrap(),
        )
        .unwrap();
        dir
    }

    /// What the board sends: a poll with telemetry, as device kd240.
    fn poll(&self, telemetry: Telemetry) {
        let url = format!("{}api/v1/devices/kd240/poll", self.server);
        let resp = ureq::post(&url)
            .header("Authorization", &format!("Bearer {DEVICE_TOKEN}"))
            .send_json(&PollRequest {
                last_seq: 0,
                telemetry,
            })
            .unwrap();
        assert_eq!(resp.status(), 200);
    }
}

fn text(b: &[u8]) -> String {
    String::from_utf8_lossy(b).into_owned()
}

fn ok(out: &Output) -> (String, String) {
    assert!(
        out.status.success(),
        "exit {:?}\nstdout: {}\nstderr: {}",
        out.status,
        text(&out.stdout),
        text(&out.stderr)
    );
    (text(&out.stdout), text(&out.stderr))
}

fn fails(out: &Output) -> String {
    assert_eq!(out.status.code(), Some(1), "stdout: {}", text(&out.stdout));
    text(&out.stderr)
}

fn detail(rig: &Rig, key: &str) -> DeviceDetail {
    let mut args = vec!["devices", "--device", "kd240", "--json"];
    let remote = rig.remote(key, "admin-token");
    args.extend(&remote[..4]);
    let (out, _) = ok(&rig.fleet(&args));
    serde_json::from_str(&out).unwrap()
}

fn keygen(rig: &Rig) -> String {
    let (out, err) = ok(&rig.fleet(&["keygen", "--name", "fleet-test", "--out", "fleet.sec"]));
    assert!(err.contains("secret key in fleet.sec"), "{err}");
    let mode = std::fs::metadata(rig.path("fleet.sec")).unwrap();
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(
        mode.permissions().mode() & 0o777,
        0o600,
        "the secret key is private"
    );
    out.trim().to_string()
}

#[test]
fn keys_and_tokens_are_made_locally() {
    let rig = Rig::new();
    let public = keygen(&rig);
    assert!(public.contains("fleet-test"), "{public}");
    // pubkey reads the same public key back from the secret key file.
    let (out, err) = ok(&rig.fleet(&["pubkey", "--key", "fleet.sec"]));
    assert_eq!(out.trim(), public);
    assert!(err.contains("fingerprint"), "{err}");
    // A key file is never overwritten.
    let err = fails(&rig.fleet(&["keygen", "--out", "fleet.sec"]));
    assert!(err.contains("fleet.sec"), "{err}");

    let (out, _) = ok(&rig.fleet(&["token", "--device", "kd240"]));
    let lines: Vec<&str> = out.lines().collect();
    assert_eq!(lines.len(), 4, "{out}");
    let token = lines[1];
    assert_eq!(
        lines[3],
        format!("kd240 {}", TokenHash::of(token).to_text())
    );
    let err = fails(&rig.fleet(&["token", "--device", "../kd240"]));
    assert!(err.contains("bad device id"), "{err}");
}

#[test]
fn publish_uploads_the_files_once_and_queues_signed_commands() {
    let rig = Rig::new();
    keygen(&rig);
    let bundle = rig.bundle("bundle-1");
    let bundle = bundle.to_str().unwrap();
    let remote = rig.remote("fleet.sec", "admin-token");

    let mut args = vec![
        "publish", "--device", "kd240", "--seq", "5", "--bundle", bundle, "--note", "first",
    ];
    args.extend(&remote);
    let (_, err) = ok(&rig.fleet(&args));
    assert_eq!(err.matches("uploaded").count(), FILES.len(), "{err}");
    assert!(err.contains("sent manifest seq 5 to kd240"), "{err}");
    // The second publish finds the files already there.
    args[4] = "6";
    let (_, err) = ok(&rig.fleet(&args));
    assert!(!err.contains("uploaded"), "{err}");

    let d = detail(&rig, "fleet.sec");
    let m = d.summary.manifest.expect("a manifest is published");
    assert_eq!(m.unverified_order().unwrap().seq(), 6);

    let mut stage = vec![
        "command", "stage", "--device", "kd240", "--seq", "7", "--bundle", bundle,
    ];
    stage.extend(&remote);
    ok(&rig.fleet(&stage));
    let mut reboot = vec![
        "command", "reboot", "--device", "kd240", "--seq", "8", "--ttl-s", "60",
    ];
    reboot.extend(&remote);
    let (_, err) = ok(&rig.fleet(&reboot));
    assert!(err.contains("sent reboot seq 8 to kd240"), "{err}");
    let queued: Vec<u64> = detail(&rig, "fleet.sec")
        .summary
        .pending_commands
        .iter()
        .map(|e| e.unverified_order().unwrap().seq())
        .collect();
    assert_eq!(queued, vec![7, 8]);

    // A stage needs a bundle; nothing is sent without one.
    let mut bare = vec!["command", "stage", "--device", "kd240", "--seq", "9"];
    bare.extend(&remote);
    assert!(fails(&rig.fleet(&bare)).contains("stage needs --bundle"));

    let mut cancel = vec!["cancel", "--device", "kd240"];
    cancel.extend(&remote[..4]);
    let (_, err) = ok(&rig.fleet(&cancel));
    assert!(err.contains("dropped kd240's queued commands"), "{err}");
    assert!(detail(&rig, "fleet.sec")
        .summary
        .pending_commands
        .is_empty());
}

#[test]
fn print_writes_the_signed_envelope_and_sends_nothing() {
    let rig = Rig::new();
    keygen(&rig);
    let bundle = rig.bundle("bundle-p");
    let (out, err) = ok(&rig.fleet(&[
        "command",
        "reboot",
        "--device",
        "kd240",
        "--seq",
        "3",
        "--key",
        "fleet.sec",
        "--print",
        "--bundle",
        bundle.to_str().unwrap(),
    ]));
    let env: emco_fleet_proto::keys::Envelope = serde_json::from_str(&out).unwrap();
    assert_eq!(env.unverified_order().unwrap().seq(), 3);
    assert!(!err.contains("uploaded"), "--print uploads nothing: {err}");
    assert!(detail(&rig, "fleet.sec").summary.manifest.is_none());
}

#[test]
fn devices_show_what_the_board_reported_escaped() {
    let rig = Rig::new();
    keygen(&rig);
    let remote = rig.remote("fleet.sec", "admin-token");
    let mut list = vec!["devices"];
    list.extend(&remote[..4]);
    let (out, _) = ok(&rig.fleet(&list));
    assert_eq!(
        out, "kd240\n  never seen\n",
        "a known device that has not polled yet"
    );

    rig.poll(Telemetry {
        hostname: "kd240".into(),
        current_system: Some(VERSION.into()),
        slots: Some(Slots {
            booted: Some("a".into()),
            active: Some("a".into()),
            try_slot: Some("b".into()),
            a: Some(VERSION.into()),
            b: None,
            available: Some(VERSION.into()),
            staged: true,
        }),
        kernel_release: "6.6.0".into(),
        kernel_version: "#1 SMP".into(),
        uptime_s: 3 * 3600 + 25 * 60,
        load: [0.5, 0.25, 0.125],
        mem_total_kib: 2048 * 1024,
        mem_available_kib: 1024 * 1024,
        temps: vec![Temp {
            name: "cpu".into(),
            milli_c: 48_500,
        }],
        failed_units: Some(0),
        run_state: "idle\x1b[2J".into(),
        results: vec![ActionResult {
            seq: 5,
            what: "manifest".into(),
            outcome: Outcome::Done,
            detail: "written".into(),
            at: 1,
        }],
        ..Default::default()
    });

    let (out, _) = ok(&rig.fleet(&list));
    assert!(out.starts_with("kd240\n"), "{out}");
    assert!(
        out.contains("  lathe      idle\\u{1b}[2J"),
        "control characters are escaped: {out}"
    );
    assert!(
        out.contains("  current    nixos-system-kd240-25.11"),
        "{out}"
    );
    assert!(
        out.contains("  slots      booted a  committed a  TRY b"),
        "{out}"
    );
    assert!(out.contains("  slot b     -"), "{out}");
    assert!(
        out.contains("  available  nixos-system-kd240-25.11 (staged)"),
        "{out}"
    );
    assert!(
        out.contains("  up 3h25m  load 0.50 0.25 0.12  mem 1024/2048 MiB free  failed units 0"),
        "{out}"
    );
    assert!(out.contains("  temp       cpu 48.5 C"), "{out}");
    assert!(
        out.contains("  result     seq 5 manifest done: written"),
        "{out}"
    );

    let mut cmd = vec!["command", "reboot", "--device", "kd240", "--seq", "11"];
    cmd.extend(&remote);
    ok(&rig.fleet(&cmd));
    let mut one = vec!["devices", "--device", "kd240"];
    one.extend(&remote[..4]);
    let (out, _) = ok(&rig.fleet(&one));
    assert!(out.contains("  queued     reboot 11"), "{out}");
    assert!(out.contains("  history    1 samples"), "{out}");
    let (all, _) = ok(&rig.fleet(&[&list[..], &["--json"]].concat()));
    let all: Vec<DeviceSummary> = serde_json::from_str(&all).unwrap();
    assert_eq!(all.len(), 1);
}

#[test]
fn what_cannot_work_fails_with_a_reason() {
    let rig = Rig::new();
    keygen(&rig);
    let err = fails(&rig.fleet(&["devices"]));
    assert!(
        err.contains("--server (or FLEET_SERVER) is needed"),
        "{err}"
    );
    let err = fails(&rig.fleet(&["devices", "--server", &rig.server]));
    assert!(
        err.contains("--admin-token-file (or FLEET_ADMIN_TOKEN_FILE) is needed"),
        "{err}"
    );
    let err = fails(&rig.fleet(&[
        "devices",
        "--server",
        &rig.server,
        "--admin-token-file",
        "wrong-token",
    ]));
    assert!(err.contains("GET ") && err.contains("401"), "{err}");
    let err = fails(&rig.fleet(&[
        "devices",
        "--server",
        &rig.server,
        "--admin-token-file",
        "missing",
    ]));
    assert!(err.contains("missing"), "{err}");

    // A bundle file that no longer matches bundle.json is refused before upload.
    let bundle = rig.bundle("bundle-bad");
    std::fs::write(bundle.join("dtb"), "changed").unwrap();
    let mut args = vec![
        "publish",
        "--device",
        "kd240",
        "--bundle",
        bundle.to_str().unwrap(),
    ];
    let remote = rig.remote("fleet.sec", "admin-token");
    args.extend(&remote);
    let err = fails(&rig.fleet(&args));
    assert!(err.contains("bundle.json says"), "{err}");
    assert!(!err.contains("uploaded"), "{err}");
    let err = fails(&rig.fleet(&[
        "publish",
        "--device",
        "kd240",
        "--bundle",
        "nowhere",
        "--key",
        "fleet.sec",
        "--print",
    ]));
    assert!(err.contains("bundle.json"), "{err}");
}
