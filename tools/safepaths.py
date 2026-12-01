"""Confine file paths given on the command line to an allowed directory.

Shared by the bench tools in this directory (emco-listen.py,
emco-probe.py, virtual-emco.py): their transcripts must be written under
the working directory, never through '..', an absolute path elsewhere or
a symlink that leads out of it.
"""

import os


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


def transcript_arg(ap, path):
    """confine(path, cwd), reporting a bad --transcript through argparse."""
    try:
        return confine(path, os.getcwd())
    except ValueError as e:
        ap.error("--transcript: %s (it must be under the working directory)"
                 % e)
