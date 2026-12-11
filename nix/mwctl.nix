# mwctl, middleware's host tool, built from the middleware commit this
# repository pins (the flake input, so the tool and the payload SDK are one
# commit). With `zenoh`: the LAN path (`--zenoh`, `scout`) needs it; the
# serial path (`--port`) is always there.
#
# middleware's flake has no mwctl package, so it is built here from the
# input's source with its own Cargo.lock (no git dependencies in it).
# Its tests are middleware's CI's, not run again here.
#
# When middleware's `mw` multicall binary lands (branch mw-single-exe), this
# file is where the package changes; the justfile's `mwctl` variable names
# the program the recipes run.
{ lib, makeRustPlatform, rust, middleware }:

let
  rustPlatform = makeRustPlatform { cargo = rust; rustc = rust; };
  manifest = lib.importTOML "${middleware}/tools/mwctl/Cargo.toml";
in
rustPlatform.buildRustPackage {
  pname = "mwctl";
  inherit (manifest.package) version;
  src = middleware;
  cargoLock.lockFile = "${middleware}/Cargo.lock";
  cargoBuildFlags = [ "-p" "mwctl" "--features" "zenoh" ];
  doCheck = false;

  meta = {
    description = "middleware's host CLI (serial, UDP and Zenoh links to a node), with the zenoh feature";
    license = with lib.licenses; [ mit asl20 ];
    mainProgram = "mwctl";
    platforms = lib.platforms.linux;
  };
}
