#!/usr/bin/env bash
# One middleware commit, everywhere it is named.
#
#   tools/check-middleware-pin.sh
#
# middleware (github.com/jvishnefske/middleware) is pinned in five kinds of
# place, and they have drifted apart before (flake.lock on one commit, the
# Cargo.lock files on another, the Nix hash keyed by a version that no
# longer existed, so the packages did not evaluate):
#
#   flake.nix                  the input's URL, ending in the commit
#   flake.lock                 the commit and its narHash
#   */Cargo.toml               `rev = "<commit>"` on every middleware dependency
#   */Cargo.lock               every `source = "git+…/middleware?…#<commit>"`
#   nix/middleware-pin.nix     the hash the Nix builds fetch the Cargo source with
#
# This fails when any of them names another commit, tracks a branch, or
# when the Nix hash is not flake.lock's. Moving the pin: README.md,
# "Moving the middleware pin".
set -euo pipefail

cd "$(dirname "$0")/.."

fail=0
bad() { printf 'pin: %s\n' "$*" >&2; fail=1; }

url='https://github.com/jvishnefske/middleware'

pin=$(sed -n 's|.*url = "github:jvishnefske/middleware/\([0-9a-f]\{40\}\)";.*|\1|p' flake.nix)
[[ -n "$pin" ]] || { echo "pin: flake.nix does not pin middleware to a 40-digit commit" >&2; exit 1; }

# flake.lock: the middleware node's rev (locked and original) and narHash.
lock=$(awk '/^    "middleware": \{/ { on = 1 } on && /^    \},?$/ { exit } on' flake.lock)
revs=$(grep -o '"rev": "[0-9a-f]*"' <<<"$lock" | sort -u)
[[ "$revs" = "\"rev\": \"$pin\"" ]] || bad "flake.lock holds $(tr '\n' ' ' <<<"$revs"), flake.nix pins $pin (nix flake update middleware)"
nar=$(sed -n 's/.*"narHash": "\(sha256-[^"]*\)".*/\1/p' <<<"$lock" | head -n 1)
[[ -n "$nar" ]] || bad "flake.lock has no narHash for middleware"

# nix/middleware-pin.nix: that hash.
grep -qF "\"$nar\"" nix/middleware-pin.nix \
    || bad "nix/middleware-pin.nix does not hold flake.lock's hash $nar"

# Cargo.toml: every dependency on the repository names the commit.
while IFS= read -r manifest; do
    while IFS= read -r line; do
        case "$line" in
            *"rev = \"$pin\""*) ;;
            *) bad "$manifest: a middleware dependency is not at rev $pin: $line" ;;
        esac
    done < <(grep -F "git = \"$url\"" "$manifest" || true)
done < <(git ls-files '*Cargo.toml')

# Cargo.lock: every package from the repository is at the commit, by rev.
locks=0
while IFS= read -r lockfile; do
    sources=$(grep -o "source = \"git+${url}[^\"]*\"" "$lockfile" | sort -u || true)
    [[ -n "$sources" ]] || continue
    locks=$((locks + 1))
    [[ "$sources" = "source = \"git+$url?rev=$pin#$pin\"" ]] \
        || bad "$lockfile: $(tr '\n' ' ' <<<"$sources")(wanted ?rev=$pin#$pin; run cargo update -p middleware there)"
done < <(git ls-files '*Cargo.lock')
[[ "$locks" -ge 3 ]] || bad "only $locks Cargo.lock files name middleware; cnc, kd240 and kd240/fleet must"

[[ "$fail" -eq 0 ]] || exit 1
echo "ok: middleware is $pin in flake.nix, flake.lock, the Cargo manifests and $locks Cargo.lock files; the Nix hash is flake.lock's"
