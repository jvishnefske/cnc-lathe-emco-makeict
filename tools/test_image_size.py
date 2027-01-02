#!/usr/bin/env python3
"""Tests for tools/image-size.py, the firmware build's flash-size check.

    python3 tools/test_image_size.py

It must count exactly the bytes a flasher writes -- the file sizes of the
PT_LOAD program headers, nothing else -- for 32- and 64-bit ELFs of either
byte order, refuse anything that is not an ELF or lies outside the
checkout, and fail the build below the minimum (the missing `-Tlink.x`
case) or above the part's flash. The ELFs here are built byte by byte, so
each test states the exact answer it expects.
"""

import contextlib
import importlib.util
import io
import os
import struct
import sys
import tempfile
import unittest
import unittest.mock

_HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("image_size", os.path.join(_HERE, "image-size.py"))
image_size = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(image_size)

PT_LOAD = 1
PT_NOTE = 4


def elf(segments, is64=False, little=True):
    """An ELF whose program headers are `segments`: (p_type, p_filesz)."""
    e = "<" if little else ">"
    ident = b"\x7fELF" + bytes([2 if is64 else 1, 1 if little else 2, 1]) + bytes(9)
    if is64:
        header = bytearray(ident + bytes(64 - 16))
        phoff, phentsize = 64, 56
        struct.pack_into(e + "Q", header, 0x20, phoff)
        struct.pack_into(e + "HH", header, 0x36, phentsize, len(segments))
        table = bytearray(phentsize * len(segments))
        for i, (kind, size) in enumerate(segments):
            struct.pack_into(e + "I", table, i * phentsize, kind)
            struct.pack_into(e + "Q", table, i * phentsize + 0x20, size)
    else:
        header = bytearray(ident + bytes(52 - 16))
        phoff, phentsize = 52, 32
        struct.pack_into(e + "I", header, 0x1C, phoff)
        struct.pack_into(e + "HH", header, 0x2A, phentsize, len(segments))
        table = bytearray(phentsize * len(segments))
        for i, (kind, size) in enumerate(segments):
            struct.pack_into(e + "I", table, i * phentsize, kind)
            struct.pack_into(e + "I", table, i * phentsize + 0x10, size)
    return bytes(header + table)


class ImageSizeTests(unittest.TestCase):
    def setUp(self):
        # Inside the checkout, where image-size.py accepts paths.
        self.dir = tempfile.TemporaryDirectory(dir=image_size.REPO)
        self.addCleanup(self.dir.cleanup)

    def write(self, name, data):
        path = os.path.join(self.dir.name, name)
        with open(path, "wb") as f:
            f.write(data)
        return path

    def main(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with unittest.mock.patch.object(sys, "argv", ["image-size.py", *argv]), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = image_size.main()
        return code, out.getvalue(), err.getvalue()

    def test_only_pt_load_file_sizes_count_in_every_elf_flavour(self):
        segments = [(PT_LOAD, 0x400), (PT_NOTE, 0x99), (PT_LOAD, 0x8000), (PT_LOAD, 0)]
        for is64 in (False, True):
            for little in (True, False):
                with self.subTest(is64=is64, little=little):
                    path = self.write(f"fw-{is64}-{little}.elf", elf(segments, is64, little))
                    self.assertEqual(image_size.loadable_bytes(path), 0x8400)

    def test_an_elf_with_no_loadable_segment_is_zero_bytes(self):
        path = self.write("empty.elf", elf([(PT_NOTE, 0x20)]))
        self.assertEqual(image_size.loadable_bytes(path), 0)

    def test_a_file_that_is_not_an_elf_is_refused(self):
        path = self.write("fw.bin", b"\x00\x01\x02\x03" + bytes(60))
        with self.assertRaises(SystemExit) as ctx:
            image_size.loadable_bytes(path)
        self.assertIn("is not an ELF file", str(ctx.exception.code))

    def test_a_path_outside_the_checkout_is_refused_before_it_is_opened(self):
        with tempfile.NamedTemporaryFile(suffix=".elf") as outside:
            outside.write(elf([(PT_LOAD, 32768)]))
            outside.flush()
            with self.assertRaises(SystemExit) as ctx:
                image_size.loadable_bytes(outside.name)
        self.assertIn("not inside", str(ctx.exception.code))
        escape = os.path.join(self.dir.name, "..", "..", "..", "etc", "passwd")
        with self.assertRaises(SystemExit):
            image_size.in_repo(escape)

    def test_a_plausible_image_passes_and_reports_its_size(self):
        path = self.write("ok.elf", elf([(PT_LOAD, 40000)]))
        code, out, err = self.main(path)
        self.assertEqual(code, 0)
        self.assertIn("40,000 bytes would be written to flash", out)
        self.assertEqual(err, "")

    def test_an_image_below_the_minimum_fails_and_names_the_usual_cause(self):
        path = self.write("gc.elf", elf([(PT_LOAD, 1200)]))
        code, _, err = self.main(path, "--min-bytes", "16384")
        self.assertEqual(code, 1)
        self.assertIn("below 16,384 bytes", err)
        self.assertIn("-Tlink.x", err)

    def test_an_image_larger_than_the_flash_fails(self):
        path = self.write("big.elf", elf([(PT_LOAD, 600_000), (PT_LOAD, 600_000)], is64=True))
        code, _, err = self.main(path)
        self.assertEqual(code, 1)
        self.assertIn("above 1,048,576 bytes", err)
        code, _, _ = self.main(path, "--max-bytes", str(2 * 1024 * 1024))
        self.assertEqual(code, 0)


if __name__ == "__main__":
    unittest.main()
