//! `emco-lathe-node`: see the crate docs.
//!
//!   emco-lathe-node [run|…]              the node (mw-posix-node's commands and MW_* environment)
//!   emco-lathe-node trust pending|accept the SSH claim's second step, as mw-posix-node's
//!   emco-lathe-node binding              the physical payload's binding specs, one line
#![forbid(unsafe_code)]

fn main() -> std::process::ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("binding") if args.len() == 1 => {
            println!("{}", emco_lathe_node::binding_specs().join(" "));
            std::process::ExitCode::SUCCESS
        }
        Some("binding") => {
            eprintln!("usage: emco-lathe-node binding");
            std::process::ExitCode::from(2)
        }
        Some("trust") => {
            let state = std::env::var_os(mw_posix_node::config::ENV_STATE)
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|| mw_posix_node::config::DEFAULT_STATE.into());
            mw_posix_node::provision::cli(&state, &args[1..])
        }
        _ => mw_posix_node::app::main_with_drivers(emco_lathe_node::DRIVERS),
    }
}
