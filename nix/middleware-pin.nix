# middleware's source hash for the Cargo git dependencies, in one place.
#
# Every Rust package here that is built by Nix (kd240/nix/package.nix,
# kd240/nix/egui.nix, kd240/fleet/nix/package.nix, nix/lathe-node.nix) takes
# its `cargoLock.outputHashes` from this file. One entry covers every crate
# of the middleware checkout (recipe-core, mw-payload, mw-posix-node, mwctl).
#
# The key is `middleware-<the version in middleware's Cargo.toml>`, the hash
# is the one flake.lock holds for the same commit (`narHash`).
# tools/check-middleware-pin.py (`just check`) fails when this file, flake.nix,
# flake.lock, a Cargo.toml or a Cargo.lock names another commit.
{
  "middleware-26.11.21" = "sha256-AinloQxGKQeEqRl6LjVZiM1ynU05VphYks5ZU/WXTvo=";
}
