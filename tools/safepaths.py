"""Confine file paths given on the command line to an allowed directory.

Shared by the bench tools in this directory (emco-listen.py,
emco-probe.py, virtual-emco.py): their transcripts must be written under
the working directory, never through '..', an absolute path elsewhere or
a symlink that leads out of it.
"""

import os
import sys


def confine(user_path, base):
    """Resolve user_path against the directory base and refuse anything that
    escapes it (through '..', an absolute path or a symlink). Returns the
    resolved path; raises ValueError otherwise."""
    root = os.path.realpath(base)
    prefix = root if root.endswith(os.sep) else root + os.sep
    resolved = os.path.realpath(os.path.join(root, user_path))
    if not resolved.startswith(prefix):
        raise ValueError("%s resolves outside %s" % (user_path, root))
    return resolved


def confine_arg(parser, path, prefix, subject="it"):
    """confine(path, cwd) for a path given on parser's command line.

    A path that escapes the working directory is reported the way
    ArgumentParser.error() reports a bad argument (the usage line, then
    "PROG: error: PREFIX<reason> (SUBJECT must be under the working
    directory)") and ends the program with exit status 2. Raising here
    keeps every path through the caller either a value or an exit."""
    try:
        return confine(path, os.getcwd())
    except ValueError as e:
        parser.print_usage(sys.stderr)
        print("%s: error: %s%s (%s must be under the working directory)"
              % (parser.prog, prefix, e, subject), file=sys.stderr)
        raise SystemExit(2) from e


def transcript_arg(ap, path):
    """confine(path, cwd), reporting a bad --transcript through argparse."""
    return confine_arg(ap, path, "--transcript: ")
