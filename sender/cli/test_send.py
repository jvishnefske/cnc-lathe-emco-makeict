#!/usr/bin/env python3
"""Tests for sender/cli/send.py, the headless PlainGcode sender.

Run with no hardware and no pyserial:

    python3 sender/cli/test_send.py

What they pin: which lines of a program are worth sending; that every path
the tool opens stays where it is allowed to be (programs and transcripts
under the working directory, ports under /dev); how machine responses are
split into lines and how XON/XOFF gates sending; and the whole send loop --
ack pacing, a machine error, a missing ack, a machine that never releases
XOFF, single-block prompting and Ctrl-C's stop sequence -- both against a
scripted transport and end to end over a real pty with a stand-in machine
on the other side.
"""

import contextlib
import importlib.util
import io
import os
import pty
import sys
import tempfile
import threading
import time
import tty
import unittest
import unittest.mock
from pathlib import Path
from types import SimpleNamespace

_HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("send", _HERE / "send.py")
send = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(send)


class ScriptedTransport:
    """A transport whose machine side is a list of responses: each write
    releases the next scripted reply, which the following reads return."""

    def __init__(self, replies=(), initial=b""):
        self.replies = list(replies)
        self.pending = bytearray(initial)
        self.written = []
        self.closed = False

    def read(self, timeout):
        if not self.pending:
            return b""
        data = bytes(self.pending)
        self.pending.clear()
        return data

    def write(self, data):
        self.written.append(data)
        if data != send.STOP_SEQUENCE and self.replies:
            self.pending += self.replies.pop(0)

    def close(self):
        self.closed = True


class NullTranscript:
    def __init__(self):
        self.entries = []

    def log(self, direction, data):
        self.entries.append((direction, data))

    def close(self):
        pass


def args_for(**over):
    base = dict(file="part.ngc", port=None, baud=9600, databits=8, parity="none", stopbits=1,
                rtscts=False, timeout=0.3, settle=0.0, single_block=False, dry_run=False,
                transcript="t.log", verbose=False)
    base.update(over)
    return SimpleNamespace(**base)


@contextlib.contextmanager
def in_tempdir():
    old = os.getcwd()
    with tempfile.TemporaryDirectory() as d:
        os.chdir(d)
        try:
            yield Path(d)
        finally:
            os.chdir(old)


def quiet():
    return contextlib.redirect_stdout(io.StringIO())


class ConfineTests(unittest.TestCase):
    def test_paths_inside_the_base_resolve_to_absolute_paths(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d).resolve()
            self.assertEqual(send.confine("a/b.ngc", d), str(root / "a" / "b.ngc"))
            self.assertEqual(send.confine(str(root / "c.ngc"), d), str(root / "c.ngc"))

    def test_escapes_and_the_base_itself_are_refused(self):
        with tempfile.TemporaryDirectory() as d:
            for bad in ("../x", "/etc/passwd", ".", "a/../.."):
                with self.assertRaises(ValueError, msg=bad):
                    send.confine(bad, d)

    def test_a_symlink_out_of_the_base_is_refused(self):
        with tempfile.TemporaryDirectory() as d, tempfile.TemporaryDirectory() as other:
            os.symlink(other, os.path.join(d, "link"))
            with self.assertRaises(ValueError):
                send.confine("link/x.ngc", d)


class LoadProgramTests(unittest.TestCase):
    def test_blank_and_comment_only_lines_are_skipped_and_numbers_kept(self):
        with in_tempdir() as d:
            (d / "p.ngc").write_text("G21\r\n\n  ; comment\n(setup)\nG0 X10 ; to start\n( a ) G1 Z-1\nM30\n")
            self.assertEqual(send.load_program("p.ngc"),
                             [(1, "G21"), (5, "G0 X10 ; to start"), (6, "( a ) G1 Z-1"), (7, "M30")])

    def test_a_program_outside_the_working_directory_is_refused(self):
        with in_tempdir():
            with self.assertRaises(ValueError):
                send.load_program("../elsewhere.ngc")


class MachineTalkTests(unittest.TestCase):
    def test_responses_split_on_cr_or_lf_and_xon_xoff_track_flow(self):
        t = ScriptedTransport(initial=b"ok\r\nerr" + bytes([send.XOFF]) + b"or: 2\n\r")
        talk = send.MachineTalk(t, NullTranscript(), verbose=False)
        self.assertEqual(talk.poll(0), ["ok", "error: 2"])
        self.assertTrue(talk.xoff)
        t.pending += bytes([send.XON])
        self.assertEqual(talk.poll(0), [])
        self.assertFalse(talk.xoff)
        self.assertEqual(talk.poll(0), [], "nothing received")

    def test_clear_to_send_waits_for_xon_and_gives_up_at_the_timeout(self):
        t = ScriptedTransport(initial=bytes([send.XOFF]) + b"<Hold>\n")
        talk = send.MachineTalk(t, NullTranscript(), verbose=False)
        talk.poll(0)
        t.pending += b"busy\n"
        with quiet():
            self.assertFalse(talk.wait_clear_to_send(0.1))
        t.pending += bytes([send.XON])
        self.assertTrue(talk.wait_clear_to_send(1.0))


class SendLoopTests(unittest.TestCase):
    lines = [(1, "G21"), (3, "G0 X5"), (4, "M30")]

    def run_blocks(self, replies, **over):
        t = ScriptedTransport(replies)
        transcript = NullTranscript()
        talk = send.MachineTalk(t, transcript, verbose=over.get("verbose", False))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            result = send._send_blocks(self.lines, args_for(**over), t, transcript, talk)
        return result, t, out.getvalue()

    def test_each_line_goes_out_cr_terminated_after_the_previous_ok(self):
        (sent, status), t, out = self.run_blocks([b"ok\r\n", b"<Idle>\nok\n", b"ok\n"])
        self.assertEqual((sent, status), (3, 0))
        self.assertEqual(t.written, [b"G21\r", b"G0 X5\r", b"M30\r"])
        self.assertIn("machine: <Idle>", out, "status reports are shown even when not verbose")
        self.assertIn("done: 3/3 block(s) sent", out)

    def test_a_machine_error_stops_the_run_at_that_line(self):
        (sent, status), t, out = self.run_blocks([b"ok\n", b"error: unsupported\n"])
        self.assertEqual((sent, status), (1, 1))
        self.assertEqual(len(t.written), 2)
        self.assertIn("machine said: error: unsupported", out)
        self.assertIn("stopping (line 3 of part.ngc)", out)

    def test_an_alarm_counts_as_an_error(self):
        (sent, status), _, out = self.run_blocks([b"ALARM: 2\n"])
        self.assertEqual((sent, status), (0, 1))
        self.assertIn("machine said: ALARM: 2", out)

    def test_no_ack_within_the_timeout_stops_the_run(self):
        (sent, status), _, out = self.run_blocks([b"ok\n"], timeout=0.1)
        self.assertEqual((sent, status), (1, 1))
        self.assertIn("no ack within", out)

    def test_verbose_prints_every_response(self):
        _, _, out = self.run_blocks([b"echo G21\nok\n", b"ok\n", b"ok\n"], verbose=True)
        self.assertIn("machine: echo G21", out)

    def test_settle_pauses_after_each_ack(self):
        with unittest.mock.patch.object(send.time, "sleep") as sleep:
            self.run_blocks([b"ok\n"] * 3, settle=0.25)
        self.assertEqual(sleep.call_args_list, [unittest.mock.call(0.25)] * 3)

    def test_a_machine_holding_xoff_stops_the_run_before_sending(self):
        t = ScriptedTransport()
        talk = send.MachineTalk(t, NullTranscript(), verbose=False)
        talk.xoff = True
        with quiet():
            sent, status = send._send_blocks(self.lines, args_for(timeout=0.1), t, NullTranscript(), talk)
        self.assertEqual((sent, status), (0, 1))
        self.assertEqual(t.written, [])

    def test_single_block_asks_before_every_line_and_stops_when_stdin_closes(self):
        with unittest.mock.patch("builtins.input", side_effect=["", EOFError()]) as ask:
            (sent, status), t, out = self.run_blocks([b"ok\n", b"ok\n"], single_block=True)
        self.assertEqual((sent, status), (1, 0))
        self.assertEqual(t.written, [b"G21\r"])
        self.assertIn("line 1 ('G21')", ask.call_args_list[0].args[0])
        self.assertIn("stdin closed; stopping.", out)


class RunTests(unittest.TestCase):
    def test_a_program_with_nothing_to_send_opens_nothing(self):
        with in_tempdir() as d:
            (d / "empty.ngc").write_text("; nothing\n\n")
            with quiet() as _, unittest.mock.patch.object(send, "open_transport") as opener:
                self.assertEqual(send.run(args_for(file="empty.ngc")), 0)
            opener.assert_not_called()
            self.assertFalse((d / "t.log").exists())

    def test_a_dry_run_lists_what_would_be_sent_and_opens_nothing(self):
        with in_tempdir() as d:
            (d / "p.ngc").write_text("G21\nM30\n")
            out = io.StringIO()
            with contextlib.redirect_stdout(out), unittest.mock.patch.object(send, "open_transport") as opener:
                self.assertEqual(send.run(args_for(file="p.ngc", dry_run=True)), 0)
            opener.assert_not_called()
            self.assertIn("would send [src line    2]: 'M30' + CR", out.getvalue())

    def test_a_port_that_will_not_open_is_reported(self):
        with in_tempdir() as d:
            (d / "p.ngc").write_text("G21\n")
            out = io.StringIO()
            with contextlib.redirect_stdout(out), \
                    unittest.mock.patch.object(send, "open_transport", side_effect=OSError("busy")):
                self.assertEqual(send.run(args_for(file="p.ngc", port="/dev/ttyUSB9")), 1)
            self.assertIn("could not open /dev/ttyUSB9: busy", out.getvalue())

    def test_ctrl_c_sends_the_stop_sequence_and_closes_the_port(self):
        with in_tempdir() as d:
            (d / "p.ngc").write_text("G21\nG0 X1\n")
            t = ScriptedTransport()
            out = io.StringIO()
            with contextlib.redirect_stdout(out), \
                    unittest.mock.patch.object(send, "open_transport", return_value=t), \
                    unittest.mock.patch.object(send, "_send_blocks", side_effect=KeyboardInterrupt):
                self.assertEqual(send.run(args_for(file="p.ngc", port="/dev/null")), 130)
            self.assertEqual(t.written, [send.STOP_SEQUENCE])
            self.assertTrue(t.closed)
            self.assertIn("ADVISORY ONLY", out.getvalue())
            log = (d / "t.log").read_text()
            self.assertIn("TX 21 18 |!.|", log)
            self.assertIn("-- closed (sent 0/2)", log)

    def test_a_stop_that_cannot_be_written_is_reported(self):
        class Dead(ScriptedTransport):
            def write(self, data):
                raise OSError("gone")
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            send.send_stop(Dead(), NullTranscript())
        self.assertIn("could not send stop: gone", out.getvalue())


class PtyEndToEndTests(unittest.TestCase):
    """send.run over a real pty, through the stdlib termios transport, with a
    stand-in machine on the master side that answers each CR-terminated line."""

    def test_a_program_streams_over_a_pty_with_ack_pacing(self):
        master, slave = pty.openpty()
        # Raw from the start, as tools/virtual-emco.py leaves its pty: no echo
        # of the banner back to the machine side before send.py opens it.
        tty.setraw(slave)
        port = os.ttyname(slave)
        received = []

        def machine():
            buf = b""
            os.write(master, b"EMCO virtual\r\n" + bytes([send.XON]))
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline and len(received) < 2:
                try:
                    chunk = os.read(master, 1024)
                except OSError:
                    return
                buf += chunk
                while b"\r" in buf:
                    line, buf = buf.split(b"\r", 1)
                    received.append(line)
                    os.write(master, b"ok\r\n")

        with in_tempdir() as d:
            (d / "p.ngc").write_text("G21\n; skip\nM30\n")
            thread = threading.Thread(target=machine, daemon=True)
            thread.start()
            out = io.StringIO()
            with contextlib.redirect_stdout(out), unittest.mock.patch.object(send, "HAVE_PYSERIAL", False):
                status = send.run(args_for(file="p.ngc", port=port, timeout=5.0, transcript="run.log"))
            thread.join(5)
            os.close(slave)
            os.close(master)
            self.assertEqual(status, 0, out.getvalue())
            self.assertEqual(received, [b"G21", b"M30"])
            self.assertIn("pyserial not installed", out.getvalue())
            self.assertIn("machine: EMCO virtual", out.getvalue())
            log = (d / "run.log").read_text()
            self.assertTrue(log.startswith("# send.py transcript started "))
            self.assertIn(" TX 47 32 31 0d |G21.|", log)
            self.assertIn("-- closed (sent 2/2)", log)


class MainTests(unittest.TestCase):
    def call_main(self, argv):
        err = io.StringIO()
        with unittest.mock.patch.object(sys, "argv", ["send.py", *argv]), contextlib.redirect_stderr(err), quiet():
            with self.assertRaises(SystemExit) as ctx:
                send.main()
        return ctx.exception.code, err.getvalue()

    def test_a_port_is_required_unless_dry_run(self):
        with in_tempdir() as d:
            (d / "p.ngc").write_text("G21\n")
            code, err = self.call_main(["p.ngc"])
            self.assertEqual(code, 2)
            self.assertIn("--port is required unless --dry-run", err)

    def test_paths_outside_their_roots_and_missing_files_are_refused(self):
        with in_tempdir() as d:
            (d / "p.ngc").write_text("G21\n")
            code, err = self.call_main(["../p.ngc", "--dry-run"])
            self.assertEqual(code, 2)
            self.assertIn("must be under the working directory", err)
            code, err = self.call_main(["p.ngc", "--port", "/etc/passwd"])
            self.assertEqual(code, 2)
            self.assertIn("ports under /dev", err)
            code, err = self.call_main(["missing.ngc", "--dry-run"])
            self.assertEqual(code, 2)
            self.assertIn("no such file", err)

    def test_a_dry_run_from_the_command_line_exits_zero(self):
        with in_tempdir() as d:
            (d / "p.ngc").write_text("G21\n")
            code, _ = self.call_main(["p.ngc", "--dry-run"])
            self.assertEqual(code, 0)


if __name__ == "__main__":
    unittest.main()
