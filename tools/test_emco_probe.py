#!/usr/bin/env python3
"""Tests for tools/emco-probe.py, the guarded active prober.

    python3 tools/test_emco_probe.py      (needs pyserial for the port tests)

The port is pyserial's loop:// port standing in for the bus, so every
byte a probe sends comes straight back as its "response" and nothing
leaves the machine. Most of what is pinned here is the safety model: no
probe is sent without --i-am-at-the-machine and the typed checklist;
tier-2 probes stay locked without --allow-motion and still need their id
typed back; every probe waits for Enter and can be skipped or end the run;
Ctrl-C sends the advisory stop byte; and --dry-run and --list send nothing.
Also: the catalogue's order and tiers, response collection by idle gap
and timeout, and the transcript.
"""

import contextlib
import importlib.util
import io
import os
import sys
import tempfile
import unittest
import unittest.mock
from types import SimpleNamespace

import serial

_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _HERE)
_spec = importlib.util.spec_from_file_location("emco_probe", os.path.join(_HERE, "emco-probe.py"))
probe = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(probe)


class RecordingLog:
    def __init__(self):
        self.lines = []

    def write(self, line):
        self.lines.append(line)

    def close(self):
        pass


class LoopPort:
    """loop:// with a record of every write, opened the way the tool opens
    a real port (its keyword arguments are kept for inspection)."""

    opened = []

    def __init__(self, **kwargs):
        LoopPort.opened.append(kwargs)
        self.ser = serial.serial_for_url("loop://", timeout=0.05)
        self.written = []

    def __getattr__(self, name):
        return getattr(self.ser, name)

    def write(self, data):
        self.written.append(data)
        return self.ser.write(data)


@contextlib.contextmanager
def in_tempdir():
    old = os.getcwd()
    with tempfile.TemporaryDirectory() as d:
        os.chdir(d)
        try:
            yield d
        finally:
            os.chdir(old)


def run_main(*argv, inputs=()):
    out, err = io.StringIO(), io.StringIO()
    answers = iter(inputs)

    def fake_input(prompt=""):
        try:
            return next(answers)
        except StopIteration:
            raise EOFError
    with unittest.mock.patch.object(sys, "argv", ["emco-probe.py", *argv]), \
            unittest.mock.patch("builtins.input", fake_input), \
            unittest.mock.patch.object(probe.time, "sleep"), \
            contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            code = probe.main()
        except SystemExit as e:
            code = e.code
    return code, out.getvalue(), err.getvalue()


class CatalogueTests(unittest.TestCase):
    def test_probes_run_safest_first_with_unique_ids(self):
        tiers = [tier for _, tier, _, _ in probe.PROBES]
        self.assertEqual(tiers, sorted(tiers))
        ids = [pid for pid, _, _, _ in probe.PROBES]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertEqual(ids[0], "cr")
        self.assertTrue(all(tier == 2 for pid, tier, _, _ in probe.PROBES if pid.startswith(("g0", "g1", "g4", "m5"))))

    def test_fmt_bytes_is_hex_and_dotted_ascii(self):
        self.assertEqual(probe.fmt_bytes(b"?\r"), "3f 0d  |?.|")

    def test_list_names_every_probe_under_its_tier(self):
        code, out, _ = run_main("--list")
        self.assertEqual(code, 0)
        self.assertIn("tier 2 — MOTION-ADJACENT (needs --allow-motion)", out)
        for pid, _, _, _ in probe.PROBES:
            self.assertIn(pid, out)

    def test_a_dry_run_shows_the_exact_bytes_and_marks_motion(self):
        code, out, _ = run_main("--dry-run", "--only", "enq,g1-tiny")
        self.assertEqual(code, 0)
        self.assertIn("bytes: 05  |.|", out)
        self.assertIn("g1-tiny      tier 2  [MOTION]", out)
        self.assertIn("2 probe(s) would run in this order.", out)
        code, out, _ = run_main("--dry-run")
        self.assertIn("%d probe(s) would run" % sum(1 for p in probe.PROBES if p[1] < 2), out)


class GateTests(unittest.TestCase):
    def test_nothing_runs_without_i_am_at_the_machine(self):
        with unittest.mock.patch.object(probe, "run_probes") as runner:
            code, out, _ = run_main("--port", "/dev/ttyUSB0")
        self.assertEqual(code, 2)
        self.assertIn("REFUSING TO RUN.", out)
        runner.assert_not_called()

    def test_a_port_is_required(self):
        code, _, err = run_main("--i-am-at-the-machine")
        self.assertEqual(code, 2)
        self.assertIn("--port is required", err)

    def test_unknown_and_locked_probe_ids_are_refused(self):
        code, _, err = run_main("--only", "nope", "--dry-run")
        self.assertEqual(code, 2)
        self.assertIn("unknown probe id(s): nope", err)
        code, _, err = run_main("--only", "cr,m5", "--i-am-at-the-machine", "--port", "/dev/x")
        self.assertEqual(code, 2)
        self.assertIn("probe(s) m5 are motion-adjacent; add --allow-motion", err)

    def test_the_checklist_must_be_typed_exactly(self):
        with in_tempdir():
            for answers in ([], ["i understand"]):
                with unittest.mock.patch.object(probe, "Log") as log:
                    code, out, _ = run_main("--i-am-at-the-machine", "--port", "/dev/x", inputs=answers)
                self.assertEqual(code, 1)
                log.assert_not_called()
                self.assertTrue("nothing was sent" in out or "aborted before opening the port" in out)

    def test_without_pyserial_only_dry_run_and_list_work(self):
        real_import = __import__

        def no_serial(name, *a, **k):
            if name == "serial":
                raise ImportError(name)
            return real_import(name, *a, **k)
        out = io.StringIO()
        with unittest.mock.patch("builtins.__import__", no_serial), contextlib.redirect_stdout(out):
            self.assertEqual(probe.run_probes(SimpleNamespace(port="/dev/x"), []), 1)
        self.assertIn("This tool needs pyserial", out.getvalue())


class PromptTests(unittest.TestCase):
    def ask(self, tier, answers):
        log = RecordingLog()
        it = iter(answers)

        def fake_input(prompt=""):
            try:
                return next(it)
            except StopIteration:
                raise EOFError
        with unittest.mock.patch("builtins.input", fake_input), contextlib.redirect_stdout(io.StringIO()):
            action = probe._prompt_probe_action("p", tier, b"\r", "desc", log)
        return action, log.lines

    def test_enter_sends_s_skips_q_and_end_of_input_quit(self):
        self.assertEqual(self.ask(0, [""])[0], "send")
        self.assertEqual(self.ask(0, ["s"]), ("skip", ["-- next probe: p (tier 0) — desc", "--   would send: 0d  |.|", "-- skipped p."]))
        self.assertEqual(self.ask(0, ["q"])[0], "quit")
        self.assertEqual(self.ask(0, [])[0], "quit")

    def test_a_motion_probe_needs_its_id_typed_back(self):
        action, lines = self.ask(2, ["", "p"])
        self.assertEqual(action, "send")
        self.assertIn("MOTION-ADJACENT tier 2", lines[0])
        self.assertEqual(self.ask(2, ["", "yes"])[0], "skip")
        self.assertEqual(self.ask(2, [""])[0], "skip", "no confirmation typed")


class PortTests(unittest.TestCase):
    def setUp(self):
        LoopPort.opened = []

    def test_collect_response_stops_after_an_idle_gap_or_the_timeout(self):
        ser = serial.serial_for_url("loop://", timeout=0.01)
        ser.write(b"OK\r")
        log = RecordingLog()
        self.assertEqual(probe.collect_response(ser, log, timeout=2.0, idle_gap=0.05), b"OK\r")
        self.assertEqual(log.lines, ["RX 4f 4b 0d  |OK.|"])
        self.assertEqual(probe.collect_response(ser, RecordingLog(), timeout=0.05), b"")

    def test_modem_state_and_a_port_without_modem_lines(self):
        ser = serial.serial_for_url("loop://")
        self.assertRegex(probe.modem_state(ser), r"^CTS=\d DSR=\d DCD=\d RI=\d$")

        class NoModem:
            @property
            def cts(self):
                raise OSError
        self.assertEqual(probe.modem_state(NoModem()), "modem lines unavailable")

    def test_a_session_sends_each_confirmed_probe_once_and_logs_the_echo(self):
        with in_tempdir(), unittest.mock.patch.object(serial, "Serial", LoopPort):
            code, out, _ = run_main("--i-am-at-the-machine", "--port", "loop", "--framing", "7E2",
                                    "--only", "cr,enq,question", "--timeout", "0.2",
                                    "--transcript", "p.log", inputs=["I UNDERSTAND", "", "s", ""])
            self.assertEqual(code, 0, out)
            opened = LoopPort.opened[0]
            self.assertEqual((opened["baudrate"], opened["bytesize"], opened["parity"], opened["stopbits"]),
                             (9600, serial.SEVENBITS, serial.PARITY_EVEN, serial.STOPBITS_TWO))
            self.assertFalse(opened["rtscts"] or opened["xonxoff"])
            with open("p.log") as f:
                log = f.read()
        self.assertIn("TX 0d  |.|", log)
        self.assertIn("-- skipped enq.", log)
        self.assertIn("-- probe question: 1 byte(s) received.", log)
        self.assertIn("-- port closed. 2 probe(s) sent.", log)

    def test_quitting_at_the_first_prompt_sends_nothing(self):
        with in_tempdir(), unittest.mock.patch.object(serial, "Serial", LoopPort):
            ports = []
            with unittest.mock.patch.object(probe, "_send_probe", side_effect=lambda ser, *a: ports.append(ser)):
                code, _, _ = run_main("--i-am-at-the-machine", "--port", "loop", "--transcript", "q.log",
                                      inputs=["I UNDERSTAND", "q"])
            self.assertEqual(code, 0)
            self.assertEqual(ports, [])
            with open("q.log") as f:
                self.assertIn("-- stopped by user before probe cr.", f.read())

    def test_silence_is_logged_as_a_finding(self):
        class Silent(LoopPort):
            def write(self, data):
                self.written.append(data)
        with in_tempdir(), unittest.mock.patch.object(serial, "Serial", Silent):
            run_main("--i-am-at-the-machine", "--port", "loop", "--only", "nak", "--timeout", "0.1",
                     "--transcript", "s.log", inputs=["I UNDERSTAND", ""])
            with open("s.log") as f:
                self.assertIn("-- probe nak: silence (0.1s).", f.read())

    def test_ctrl_c_sends_the_advisory_stop_and_closes_the_port(self):
        made = []

        class Tracked(LoopPort):
            def __init__(self, **kw):
                super().__init__(**kw)
                made.append(self)
        with in_tempdir(), unittest.mock.patch.object(serial, "Serial", Tracked), \
                unittest.mock.patch.object(probe, "_prompt_probe_action", side_effect=KeyboardInterrupt):
            code, _, _ = run_main("--i-am-at-the-machine", "--port", "loop", "--transcript", "c.log",
                                  inputs=["I UNDERSTAND"])
            self.assertEqual(code, 130)
            self.assertEqual(made[0].written, [b"\x18"])
            self.assertFalse(made[0].ser.is_open)
            with open("c.log") as f:
                text = f.read()
        self.assertIn("USE THE MAINS SWITCH", text)

    def test_a_port_that_will_not_open_is_logged(self):
        def refuse(**kw):
            raise serial.SerialException("no such device")
        with in_tempdir(), unittest.mock.patch.object(serial, "Serial", refuse):
            code, _, _ = run_main("--i-am-at-the-machine", "--port", "/dev/ttyUSB7", "--transcript", "o.log",
                                  inputs=["I UNDERSTAND"])
            self.assertEqual(code, 1)
            with open("o.log") as f:
                self.assertIn("could not open /dev/ttyUSB7: no such device", f.read())


if __name__ == "__main__":
    unittest.main()
