#!/usr/bin/env bash
# ok and fail only echo, so `cond && ok … || fail …` is if-then-else here.
# shellcheck disable=SC2015
# Smoke test of bringup.sh's argument and board-input handling, with no
# board: ssh and scp are stand-ins (on PATH) that answer from a temp dir
# and record what they were asked to run.
#
#   kd240/nix/tests/bringup-smoke.sh kd240/scripts/bringup.sh kd240/scripts/emco-mesh-enroll
#
# Needs bash, coreutils, openssl, curl, python3.
set -euo pipefail
bringup=${1:?usage: bringup-smoke.sh BRINGUP.SH EMCO-MESH-ENROLL}
enroll=${2:?usage: bringup-smoke.sh BRINGUP.SH EMCO-MESH-ENROLL}
bringup=$(realpath "$bringup") enroll=$(realpath "$enroll")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fails=0
ok()   { echo "ok    $*"; }
fail() { echo "FAIL  $*"; fails=$((fails + 1)); }

mkdir -p "$work/bin" "$work/tmp"
# The stand-ins' interpreter is this bash (the Nix sandbox has no /usr/bin/env).
bash=$(command -v bash)
printf 'UNIT=0123456789abcdef\nPROCESS=1111111111111111\n' >"$work/ids"
# The board's lathe service, for step 5: plain HTTP on a loopback port, the
# way the board's own 127.0.0.1:8080 is. GET /api/state answers from
# state.json; POST /api/command is logged with its Authorization header and
# body, and homes the lathe. Every request line goes to http.log.
cat >"$work/service.py" <<'EOS'
import http.server, json, sys
work, port = sys.argv[1], int(sys.argv[2])
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def note(self, line):
        with open(work + "/http.log", "a") as f: f.write(line + "\n")
    def answer(self, body):
        self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        self.note("GET " + self.path)
        with open(work + "/state.json", "rb") as f: self.answer(f.read())
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0))).decode()
        self.note("POST %s auth=%s body=%s" % (self.path, self.headers.get("Authorization"), body))
        with open(work + "/state.json") as f: state = json.load(f)
        state["session"]["dro"]["homed"] = True
        with open(work + "/state.json", "w") as f: json.dump(state, f)
        self.answer(b"{}")
http.server.HTTPServer(("127.0.0.1", port), H).serve_forever()
EOS
python=$(command -v python3)
# ssh: options and the host dropped, the command looked up; every command
# is logged one per line. With -L it is the tunnel: logged as TUNNEL, and
# the lathe service stands at its local end until it is killed (or, with
# no-tunnel there, nothing does and it fails as a refused forward would).
cat >"$work/bin/ssh" <<EOS
#!$bash
fwd=""
while [[ \$# -gt 0 ]]; do case "\$1" in -o) shift 2;; -L) fwd=\$2; shift 2;; -*) shift;; *@*) shift; break;; *) break;; esac; done
if [[ -n "\$fwd" ]]; then
  printf 'TUNNEL %s\n' "\$fwd" >>"$work/ssh.log"
  [[ ! -e "$work/no-tunnel" ]] || exit 255
  local_port=\${fwd#127.0.0.1:}
  exec "$python" -I "$work/service.py" "$work" "\${local_port%%:*}"
fi
cmd="\$*"
printf '%s\n' "\$cmd" >>"$work/ssh.log"
export EMCO_ENROLL_DIR=$work/tls EMCO_MESH_IDS=$work/ids
case "\$cmd" in
  true) exit 0;;
  "systemctl show mw-posix-node -p Environment --value") echo "MW_PORT=7450 MW_POSIX_NODE_DRIVER=\$(cat "$work/driver") MW_GATEWAY_DOWNLINK=app/unit/**";;
  "journalctl -b -u mw-posix-node --no-pager -o cat") echo "mw-posix-node: driver \$(cat "$work/driver")";;
  "sudo cat /var/lib/emco-kd240/token") echo "the-boards-token";;
  "cat /run/emco-mesh/ids") cat "$work/ids";;
  "command -v emco-mesh-enroll") exit 0;;
  "sudo emco-mesh-enroll install "*) eval "set -- \${cmd#sudo emco-mesh-enroll install }"; printf '%s\n' "\$@" >"$work/install-args"; exit 1;;
  "sudo emco-mesh-enroll "*) exec "$enroll" \${cmd#sudo emco-mesh-enroll };;
  *) exit 1;;
esac
EOS
cat >"$work/bin/scp" <<EOS
#!$bash
printf '%s\n' "\$*" >>"$work/scp.log"
EOS
chmod +x "$work/bin/ssh" "$work/bin/scp"
export PATH=$work/bin:$PATH
cd "$work"

# ---- --host and --user: names only, refused before any ssh
for bad in "-oProxyCommand=x" "a b" "h;id" "" "user@h" "x/../y"; do
    : >"$work/ssh.log"
    out=$("$bringup" --step 8 --host "$bad" 2>&1) && rc=0 || rc=$?
    [[ "$rc" -eq 2 ]] && grep -q "host" <<<"$out" && [[ ! -s "$work/ssh.log" ]] \
        && ok "--host '$bad' refused, nothing run" || fail "--host '$bad' (rc $rc): $out"
    out=$("$bringup" --step 8 --user "$bad" 2>&1) && rc=0 || rc=$?
    [[ "$rc" -eq 2 ]] && grep -q "user" <<<"$out" && [[ ! -s "$work/ssh.log" ]] \
        && ok "--user '$bad' refused, nothing run" || fail "--user '$bad' (rc $rc): $out"
done

# ---- the board's ids: 16 hex digits, or nothing is built from them
out=$("$bringup" --step 8 --host fake 2>&1) && rc=0 || rc=$?
grep -q "kd240-0123456789abcdef.csr" <<<"$out" && ok "good ids: the CSR path names the unit id" \
    || fail "good ids (rc $rc): $out"
for bad in "../../etc/x" "0123456789ABCDEF" "0123" "0123456789abcdef0"; do
    printf 'UNIT=%s\nPROCESS=1111111111111111\n' "$bad" >"$work/ids"
    out=$("$bringup" --step 8 --host fake --apply 2>&1) && rc=0 || rc=$?
    [[ "$rc" -eq 1 ]] && grep -q "ids" <<<"$out" && [[ -z "$(find "$work" -maxdepth 3 -name '*.csr')" ]] \
        && ok "UNIT='$bad' refused, no file made" || fail "UNIT='$bad' (rc $rc): $out"
done
printf 'UNIT=0123456789abcdef\nPROCESS=../x\n' >"$work/ids"
out=$("$bringup" --step 8 --host fake 2>&1) && rc=0 || rc=$?
[[ "$rc" -eq 1 ]] && grep -q "ids" <<<"$out" && ok "PROCESS='../x' refused" || fail "PROCESS='../x' (rc $rc): $out"
printf 'UNIT=0123456789abcdef\nPROCESS=1111111111111111\n' >"$work/ids"

# ---- --cert with spaces and shell characters reaches the board as one word
# shellcheck disable=SC2016  # literal on purpose: it must never run
odd='my cert;$(touch pwned).crt'
cp /dev/null "$work/$odd"; cp /dev/null "$work/ca.pem"
"$bringup" --step 8 --host fake --apply --cert "$work/$odd" --ca "$work/ca.pem" >/dev/null 2>&1 || true
if [[ -f "$work/install-args" ]] && [[ "$(head -1 "$work/install-args")" = "/tmp/$odd" ]] && [[ ! -e "$work/pwned" ]]; then
    ok "the cert's name is quoted on the board's side"
else
    fail "cert name quoting: $(cat "$work/install-args" 2>/dev/null || echo 'no install')"
fi

# ---- step 5: the lathe service is asked through the SSH tunnel only
port=$(python3 -I -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
fresh() {
    : >"$work/ssh.log"; : >"$work/http.log"; rm -f "$work/no-tunnel"
    echo "${1:-sim}" >"$work/driver"
    echo '{"transport":"mesh","mesh":{"processState":"Idle"},"session":{"run":"idle","dro":{"homed":false}}}' >"$work/state.json"
}
listening() { (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; }
closed() { for _ in 1 2 3 4 5 6 7 8 9 10; do listening || return 0; sleep 0.2; done; return 1; }
step5() { "$bringup" --step 5 --host fake --tunnel-port "$port" "$@" 2>&1; }

for bad in "" "abc" "80;id" "0" "65536" "123456" "-1"; do
    fresh
    out=$(step5 --tunnel-port "$bad") && rc=0 || rc=$?
    [[ "$rc" -eq 2 ]] && grep -q "tunnel-port" <<<"$out" && [[ ! -s "$work/ssh.log" ]] \
        && ok "--tunnel-port '$bad' refused, nothing run" || fail "--tunnel-port '$bad' (rc $rc): $out"
done

fresh
out=$(step5) && rc=0 || rc=$?
[[ "$rc" -eq 0 ]] && grep -q "transport mesh, run idle" <<<"$out" && grep -q "process state heard: Idle" <<<"$out" \
    && ok "check only: the state is read" || fail "step 5 check (rc $rc): $out"
grep -qx "TUNNEL 127.0.0.1:$port:127.0.0.1:8080" "$work/ssh.log" \
    && ok "through a tunnel to the board's loopback 8080" || fail "no tunnel: $(cat "$work/ssh.log")"
grep -q . "$work/http.log" && ! grep -qv "^GET /api/state$" "$work/http.log" \
    && ok "check only: GET /api/state and nothing else" || fail "check only sent: $(cat "$work/http.log")"
grep -q "//fake\|fake:8080" <<<"$out" && fail "the board is named in a URL: $out" \
    || ok "no URL names the board"
closed && ok "the tunnel is closed afterwards" || fail "the tunnel is still open"

fresh
out=$(step5 --apply) && rc=0 || rc=$?
[[ "$rc" -eq 0 ]] && grep -q "homed after" <<<"$out" && ok "--apply on the sim driver: homed" \
    || fail "step 5 --apply (rc $rc): $out"
[[ "$(grep -c "^POST" "$work/http.log")" -eq 1 ]] \
    && grep -qx 'POST /api/command auth=Bearer the-boards-token body={"kind":"home"}' "$work/http.log" \
    && ok "one home command, with the board's token, through the tunnel" \
    || fail "the command: $(grep "^POST" "$work/http.log" || echo none)"
closed && ok "the tunnel is closed afterwards" || fail "the tunnel is still open"

# The interlock this step exists for: nothing is commanded unless the
# physical node runs the simulator.
fresh kd240
out=$(step5 --apply) && rc=0 || rc=$?
[[ "$rc" -eq 1 ]] && grep -q "not commanding" <<<"$out" && ! grep -q "^POST" "$work/http.log" \
    && ok "--apply on the kd240 driver: nothing commanded" || fail "kd240 driver (rc $rc): $out; $(cat "$work/http.log")"
closed && ok "the tunnel is closed afterwards" || fail "the tunnel is still open"

# No tunnel, no request: nothing falls back to the LAN.
fresh
touch "$work/no-tunnel"
out=$(step5 --apply) && rc=0 || rc=$?
[[ "$rc" -eq 1 ]] && grep -q "tunnel to the lathe service" <<<"$out" && [[ ! -s "$work/http.log" ]] \
    && ! grep -q "sudo cat /var/lib/emco-kd240/token" "$work/ssh.log" \
    && ok "no tunnel: the step fails, no request made, the token never read" \
    || fail "no tunnel (rc $rc): $out"
rm -f "$work/no-tunnel"

echo "$fails failure(s)"
[[ "$fails" -eq 0 ]]
