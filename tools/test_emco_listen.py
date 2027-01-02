#!/usr/bin/env python3
"""Tests for tools/emco-listen.py, the passive RS-485 bus logger.

    python3 tools/test_emco_listen.py      (needs pyserial, like the tool)

The ports are pyserial's own loop:// ports, so what a test writes is what
the logger hears and nothing leaves the machine. What they pin: framing
strings map to the UART settings they name, and anything else is refused;
the port is opened with RTS/DTR low and no flow control, and the tool
never writes to it; received bytes are logged as hex+ASCII lines; modem
lines are logged only when they change; the printable score; a single
listen and a baud/framing sweep, including the summary order, a setting
that cannot open, an interrupted sweep and a silent bus; and that the
transcript is always written, under the working directory only.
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
_spec = importlib.util.spec_from_file_location("emco_listen", os.path.join(_HERE, "emco-listen.py"))
listen = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(listen)
# The real opener, for tests that replace listen.open_readonly.
open_loop = listen.open_readonly


class RecordingLog:
    def __init__(self):
        self.lines = []

    def write(self, line, echo=True):
        self.lines.append(line)


@contextlib.contextmanager
def in_tempdir():
    old = os.getcwd()
    with tempfile.TemporaryDirectory() as d:
        os.chdir(d)
        try:
            yield d
        finally:
            os.chdir(old)


def loop_with(data):
    """A loop:// port that will deliver `data` to its next reads."""
    ser = open_loop("loop://", 9600, "8N1")
    ser.write(data)  # loop:// hands written bytes back to read()
    return ser


class FramingTests(unittest.TestCase):
    def test_each_framing_names_bits_parity_and_stop_bits(self):
        self.assertEqual(listen.parse_framing("8N1"), (serial.EIGHTBITS, serial.PARITY_NONE, serial.STOPBITS_ONE))
        self.assertEqual(listen.parse_framing("7e2"), (serial.SEVENBITS, serial.PARITY_EVEN, serial.STOPBITS_TWO))
        self.assertEqual(listen.parse_framing("8O1")[1], serial.PARITY_ODD)

    def test_malformed_framings_are_refused(self):
        with self.assertRaises(ValueError):
            listen.parse_framing("8N")
        for bad in ("9N1", "8X1", "8N3"):
            with self.assertRaises(KeyError, msg=bad):
                listen.parse_framing(bad)


class OpenReadonlyTests(unittest.TestCase):
    def test_the_port_opens_with_rts_dtr_low_and_no_flow_control(self):
        ser = listen.open_readonly("loop://", 19200, "7E1")
        try:
            self.assertTrue(ser.is_open)
            self.assertEqual((ser.baudrate, ser.bytesize, ser.parity, ser.stopbits),
                             (19200, serial.SEVENBITS, serial.PARITY_EVEN, serial.STOPBITS_ONE))
            self.assertFalse(ser.rts)
            self.assertFalse(ser.dtr)
            self.assertFalse(ser.rtscts or ser.dsrdtr or ser.xonxoff)
            self.assertEqual(ser.timeout, 0.05)
        finally:
            ser.close()


class FormattingTests(unittest.TestCase):
    def test_hexdump_lines_are_padded_hex_and_dotted_ascii(self):
        lines = list(listen.hexdump_lines(b"AB\x00\x7f" + bytes(range(0x30, 0x40)), width=8))
        self.assertEqual(lines[0], "41 42 00 7f 30 31 32 33  |AB..0123|")
        self.assertEqual(len(lines), 3)
        self.assertEqual(lines[1], "34 35 36 37 38 39 3a 3b  |456789:;|")
        self.assertEqual(lines[2], "3c 3d 3e 3f" + " " * 13 + " |<=>?|", "a short last line is padded")
        self.assertEqual(list(listen.hexdump_lines(b"")), [])

    def test_printable_score_counts_text_and_whitespace(self):
        self.assertEqual(listen.printable_score(b""), 0.0)
        self.assertEqual(listen.printable_score(b"ok\r\n"), 1.0)
        self.assertEqual(listen.printable_score(b"a\x00\xff\t"), 0.5)

    def test_modem_lines_are_read_and_a_port_without_them_gives_none(self):
        ser = listen.open_readonly("loop://", 9600, "8N1")
        try:
            self.assertEqual(set(listen.modem_lines(ser)), {"CTS", "DSR", "DCD", "RI"})
        finally:
            ser.close()

        class NoModem:
            @property
            def cts(self):
                raise OSError("no modem lines")
        self.assertEqual(listen.modem_lines(NoModem()), {})


class ListenOnceTests(unittest.TestCase):
    def test_received_bytes_are_logged_and_returned_and_nothing_is_written(self):
        ser = loop_with(b"EMCO\r\n\x02\x03")
        writes = []
        ser.write = lambda data: writes.append(data)  # from here on, any write would show
        log = RecordingLog()
        try:
            data, score = listen.listen_once(ser, log, duration=0.2, modem_interval=0.05, echo=False)
        finally:
            ser.close()
        self.assertEqual(data, b"EMCO\r\n\x02\x03")
        self.assertEqual(score, 0.75)
        rx = [line for line in log.lines if line.startswith("RX ")]
        self.assertEqual(rx, ["RX 45 4d 43 4f 0d 0a 02 03" + " " * 26 + "|EMCO....|"])
        self.assertEqual(writes, [], "the listener must never transmit")

    def test_modem_lines_are_logged_once_per_change(self):
        states = iter([{"CTS": 0}, {"CTS": 0}, {"CTS": 1}, {"CTS": 1}])
        fake = SimpleNamespace(read=lambda n: b"")
        log = RecordingLog()
        with unittest.mock.patch.object(listen, "modem_lines", side_effect=lambda ser: next(states, {"CTS": 1})):
            listen.listen_once(fake, log, duration=0.05, modem_interval=0.0, echo=False)
        self.assertEqual([line for line in log.lines if line.startswith("MODEM")], ["MODEM CTS=0", "MODEM CTS=1"])


def args_for(**over):
    base = dict(port="loop://", baud=9600, framing="8N1", duration=0.1, modem_interval=0.05,
                bauds=None, framings=None, dwell=0.05, quiet_sweep=True, sweep=False,
                transcript="t.log")
    base.update(over)
    return SimpleNamespace(**base)


class CommandTests(unittest.TestCase):
    def test_a_silent_single_listen_says_what_to_try_next(self):
        log = RecordingLog()
        listen.cmd_single(args_for(), log)
        self.assertIn("listening on loop:// @ 9600 8N1 (read-only; TX never driven)", log.lines[0])
        self.assertEqual(log.lines[-2], "-- done: 0 byte(s), printable ratio 0%")
        self.assertTrue(log.lines[-1].startswith("-- heard nothing."))

    def test_a_single_listen_that_hears_something_reports_it(self):
        ser = loop_with(b"hello")
        log = RecordingLog()
        with unittest.mock.patch.object(listen, "open_readonly", return_value=ser):
            listen.cmd_single(args_for(), log)
        self.assertEqual(log.lines[-1], "-- done: 5 byte(s), printable ratio 100%")
        self.assertFalse(ser.is_open, "the port is closed afterwards")

    def test_a_sweep_tries_every_setting_and_ranks_the_most_printable_first(self):
        heard = {(1200, "8N1"): b"\x00\x01ab", (9600, "8N1"): b"PC TURN 50", (9600, "7E1"): b""}

        def opener(port, baud, framing):
            if framing == "7O1":
                raise ValueError("unsupported here")
            return loop_with(heard.get((baud, framing), b""))

        log = RecordingLog()
        with unittest.mock.patch.object(listen, "open_readonly", side_effect=opener):
            listen.cmd_sweep(args_for(bauds=[1200, 9600], framings="8N1,7E1,7O1"), log)
        self.assertIn("-- sweep: 2 baud(s) x 3 framing(s), 0.1s each.", log.lines[0])
        self.assertIn("--   1200 7O1: cannot open (unsupported here)", log.lines)
        self.assertIn("--   9600 8N1:    10 byte(s), printable 100%", log.lines)
        summary = log.lines[log.lines.index("== sweep summary (best first) ==") + 1:]
        self.assertEqual(len(summary), 2, "settings that heard nothing are left out")
        self.assertTrue(summary[0].startswith("    9600 8N1     10 bytes  100% printable  'PC TURN 50'"))
        self.assertTrue(summary[1].startswith("    1200 8N1      4 bytes   50% printable  '..ab'"))

    def test_a_sweep_that_hears_nothing_says_so_and_ctrl_c_keeps_partial_results(self):
        calls = []

        def opener(port, baud, framing):
            calls.append((baud, framing))
            if len(calls) == 3:
                raise KeyboardInterrupt
            return open_loop("loop://", baud, framing)

        log = RecordingLog()
        with unittest.mock.patch.object(listen, "open_readonly", side_effect=opener):
            listen.cmd_sweep(args_for(), log)  # the default bauds and framings
        self.assertEqual(calls[:2], [(300, "8N1"), (300, "7E1")])
        self.assertIn("-- sweep interrupted; partial results follow.", log.lines)
        self.assertTrue(log.lines[-1].startswith("  (no data heard on any setting"))


class MainTests(unittest.TestCase):
    def run_main(self, *argv):
        out = io.StringIO()
        with unittest.mock.patch.object(sys, "argv", ["emco-listen.py", *argv]), contextlib.redirect_stdout(out):
            listen.main()
        return out.getvalue()

    def test_a_listen_writes_its_transcript_under_the_working_directory(self):
        with in_tempdir() as d:
            out = self.run_main("--port", "loop://", "--duration", "0.1", "--transcript", "run.log")
            self.assertIn("transcript: %s" % os.path.join(os.path.realpath(d), "run.log"), out)
            with open("run.log") as f:
                text = f.read()
            self.assertIn("# emco-listen transcript, started ", text)
            self.assertIn("-- done: 0 byte(s)", text)

    def test_a_sweep_runs_from_the_command_line(self):
        with in_tempdir():
            self.run_main("--port", "loop://", "--sweep", "--bauds", "4800", "--framings", "8N2",
                          "--dwell", "0.05", "--quiet-sweep", "--transcript", "s.log")
            with open("s.log") as f:
                self.assertIn("--   4800 8N2:     0 byte(s)", f.read())

    def test_a_transcript_outside_the_working_directory_is_refused(self):
        with in_tempdir():
            err = io.StringIO()
            with contextlib.redirect_stderr(err), self.assertRaises(SystemExit) as ctx:
                self.run_main("--port", "loop://", "--transcript", "../escape.log")
            self.assertEqual(ctx.exception.code, 2)
            self.assertIn("it must be under the working directory", err.getvalue())

    def test_ctrl_c_and_serial_errors_end_the_run_with_a_logged_reason(self):
        with in_tempdir():
            with unittest.mock.patch.object(listen, "cmd_single", side_effect=KeyboardInterrupt):
                self.run_main("--port", "loop://", "--transcript", "c.log")
            with open("c.log") as f:
                self.assertIn("-- stopped by user.", f.read())
            with unittest.mock.patch.object(listen, "cmd_single", side_effect=serial.SerialException("port vanished")), \
                    self.assertRaises(SystemExit) as ctx:
                self.run_main("--port", "loop://", "--transcript", "e.log")
            self.assertEqual(ctx.exception.code, 1)
            with open("e.log") as f:
                self.assertIn("-- serial error: port vanished", f.read())


if __name__ == "__main__":
    unittest.main()
