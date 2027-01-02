"""claim-link: a node's local serial link on the KD240, as a PTY that is always drained.

One per node, as root, in a unit of its own (emco-mesh-claim-link-<node>,
kd240/nix/mesh.nix, claimLink). In DIR (/run/emco-mesh-claim-<node>: root's,
0710, its group the node's, so the node passes through it and nobody, the
node included, can list it):

  tty   a symlink to the slave of a PTY this process owns: the node's
        MW_POSIX_NODE_LOCAL_SERIAL. The slave is handed to the node's user
        (--owner), mode 0600. The node's PrivateDevices /dev still has the
        host's PTYs (systemd binds /dev/pts into it), so it opens the slave
        by this path; it owns nothing else here.
  sock  a unix socket, root's, 0600, at most one client at a time (a new
        client replaces the old). A client is also checked by its
        credentials (SO_PEERCRED): any uid not in --allow-uid (default: this
        process's own, root) is closed at once. claim.sh runs
        `sudo socat - UNIX-CONNECT:…/sock` over ssh for mwctl on the laptop.

The slave is open to root and to the node's uid only. Each node has a uid
of its own (mw-posix-node, mw-posix-node-process), so neither can open the
other's slave, and the board refuses TIOCSTI without CAP_SYS_ADMIN
(dev.tty.legacy_tiocsti = 0), so not even a node can push input into its
own. What a node writes to its slave reaches root's client: that is the
node's own output, which mwctl checks as it would a serial port's.

The node writes every publication to its local link as well, waiting up to
200 ms per frame for a write. So with no client attached everything the
node writes is read and dropped, and a slow client is dropped rather than
let the PTY fill. The slave is held open here, raw, so the master never
sees EIO when the node closes it.

DIR is where this process, as root, changes modes, makes a link and removes
names, so it is confined: root works under /run only (the unit's
RuntimeDirectory), anyone else (the tests, a trial run) under the temporary
directory only. A DIR that resolves anywhere else, through '..', an absolute
path or a symlink, is refused before anything is touched.

No dependencies beyond Python's standard library:
  python3 -I claim-link.py --dir DIR [--owner USER] [--allow-uid UID]...
"""

import argparse
import errno
import os
import pty
import pwd
import struct
import select
import signal
import socket
import sys
import tempfile
import tty

# What may wait for a slow client, or for the node, before it is dropped.
MAX_PENDING = 1 << 20
CHUNK = 1 << 16


def log(msg):
    print(f"claim-link: {msg}", file=sys.stderr, flush=True)


def allowed_root():
    """The only tree a claim link's directory may be in: /run for root, the
    temporary directory for anyone else."""
    return "/run" if os.geteuid() == 0 else tempfile.gettempdir()


def confine(user_path, base):
    """Resolve user_path against the directory base and refuse anything
    that escapes it (through '..', an absolute path or a symlink). Returns
    the resolved path; raises ValueError otherwise."""
    root = os.path.realpath(base)
    prefix = root if root.endswith(os.sep) else root + os.sep
    resolved = os.path.realpath(os.path.join(root, user_path))
    if not resolved.startswith(prefix):
        raise ValueError(f"{user_path} resolves outside {root}")
    return resolved


def claim_dir(path):
    """The directory to work in: given, inside the allowed root, and there.
    Returns it resolved; ValueError says why not."""
    if not path:
        raise ValueError("no directory: give --dir or set RUNTIME_DIRECTORY")
    try:
        directory = confine(path, allowed_root())
    except ValueError as e:
        raise ValueError(f"refused: {e}") from e
    if not os.path.isdir(directory):
        raise ValueError(f"no directory ({directory!r}): give --dir or set RUNTIME_DIRECTORY")
    return directory


def peer_uid(conn):
    """The connecting process's uid, from the kernel (SO_PEERCRED)."""
    creds = conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
    _pid, uid, _gid = struct.unpack("3i", creds)
    return uid


class Link:
    def __init__(self, directory, owner=None, allow=None):
        self.dir = confine(directory, allowed_root())
        self.allow = set(allow) if allow else {os.geteuid()}
        pw = pwd.getpwnam(owner) if owner is not None else None
        # The directory stays this process's. The node only passes through
        # it to its tty (path lookup needs search only), so its group gets
        # search, not read, and nobody else gets anything; with no owner it
        # is this process's alone.
        if pw is not None:
            os.chown(self.dir, -1, pw.pw_gid)
            os.chmod(self.dir, 0o710)
        else:
            os.chmod(self.dir, 0o700)
        self.master, self.slave = pty.openpty()
        tty.setraw(self.slave)
        # Mode first: once the slave is the node's, changing it would need
        # CAP_FOWNER, which the unit does not have (CAP_CHOWN only).
        os.fchmod(self.slave, 0o600)
        if pw is not None:
            os.fchown(self.slave, pw.pw_uid, pw.pw_gid)
        os.set_blocking(self.master, False)
        self.tty_path = os.path.join(self.dir, "tty")
        self.sock_path = os.path.join(self.dir, "sock")
        # Atomic: the node never sees a half-made or stale link.
        tmp = os.path.join(self.dir, f".tty.{os.getpid()}")
        os.symlink(os.ttyname(self.slave), tmp)
        os.replace(tmp, self.tty_path)
        if os.path.lexists(self.sock_path):
            os.unlink(self.sock_path)
        old = os.umask(0o177)
        try:
            self.listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            self.listener.bind(self.sock_path)
        finally:
            os.umask(old)
        os.chmod(self.sock_path, 0o600)
        self.listener.listen(1)
        self.listener.setblocking(False)
        self.client = None
        self.to_client = bytearray()
        self.to_node = bytearray()
        log(f"{self.tty_path} -> {os.ttyname(self.slave)}, clients on {self.sock_path}")

    def drop_client(self, why):
        if self.client is not None:
            log(f"client gone ({why})")
            self.client.close()
        self.client = None
        self.to_client.clear()
        self.to_node.clear()

    def accept(self):
        try:
            conn, _ = self.listener.accept()
        except BlockingIOError:
            return
        uid = peer_uid(conn)
        if uid not in self.allow:
            log(f"refused a peer with uid {uid} (allowed: {sorted(self.allow)})")
            conn.close()
            return
        if self.client is not None:
            self.drop_client("replaced by a new client")
        conn.setblocking(False)
        self.client = conn
        log("client attached")

    def from_node(self):
        try:
            data = os.read(self.master, CHUNK)
        except BlockingIOError:
            return
        except OSError as e:
            if e.errno == errno.EIO:  # cannot happen while the slave is held
                return
            raise
        if self.client is None:
            return  # drained: nobody listening
        self.to_client += data
        if len(self.to_client) > MAX_PENDING:
            self.drop_client("too slow")

    def from_client(self):
        try:
            data = self.client.recv(CHUNK)
        except BlockingIOError:
            return
        except OSError as e:
            self.drop_client(str(e))
            return
        if not data:
            self.drop_client("closed")
            return
        self.to_node += data
        if len(self.to_node) > MAX_PENDING:
            # The node is not reading its link.
            self.drop_client("the node is not reading")

    def flush(self):
        if self.client is not None and self.to_client:
            try:
                n = self.client.send(self.to_client)
                del self.to_client[:n]
            except BlockingIOError:
                # The client's socket buffer is full: the bytes stay queued
                # for the next round of select().
                pass
            except OSError as e:
                self.drop_client(str(e))
        if self.to_node:
            try:
                n = os.write(self.master, self.to_node)
                del self.to_node[:n]
            except BlockingIOError:
                # The pty is full: the bytes stay queued for the next round.
                pass

    def _poll_once(self):
        rd = [self.master, self.listener]
        wr = []
        if self.client is not None:
            rd.append(self.client)
            if self.to_client:
                wr.append(self.client)
        if self.to_node:
            wr.append(self.master)
        r, w, _ = select.select(rd, wr, [])
        if self.master in r:
            self.from_node()
        if self.listener in r:
            self.accept()
        if self.client is not None and self.client in r:
            self.from_client()
        if w or self.to_client or self.to_node:
            self.flush()

    def run(self):
        while True:
            self._poll_once()

    def close(self):
        for p in (self.sock_path, self.tty_path):
            try:
                os.unlink(p)
            except FileNotFoundError:
                # Already gone (never made, or removed by hand): nothing to do.
                pass


def main():
    p = argparse.ArgumentParser(description="the claim link's PTY daemon")
    p.add_argument("--dir", default=os.environ.get("RUNTIME_DIRECTORY", "").split(":")[0],
                   help="where tty and sock go (default: $RUNTIME_DIRECTORY)")
    p.add_argument("--owner", help="the user the PTY's slave is handed to (the node's)")
    p.add_argument("--allow-uid", type=int, action="append", default=[],
                   help="a uid that may connect (repeatable; default: this process's own)")
    a = p.parse_args()
    try:
        directory = claim_dir(a.dir)
    except ValueError as e:
        log(str(e))
        return 1
    link = Link(directory, a.owner, a.allow_uid)

    def stop(signum, _frame):
        link.close()
        sys.exit(0)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        link.run()
    finally:
        link.close()


if __name__ == "__main__":
    sys.exit(main())
