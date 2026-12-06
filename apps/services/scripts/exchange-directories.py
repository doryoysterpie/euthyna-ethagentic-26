"""Exchange two directories with one filesystem operation."""

import ctypes
import os
import sys


def exchange(source, destination):
    libc = ctypes.CDLL(None, use_errno=True)
    source, destination = os.fsencode(source), os.fsencode(destination)
    if sys.platform == "darwin":
        rename = libc.renamex_np
        rename.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
        result = rename(source, destination, 2)  # RENAME_SWAP
    elif sys.platform.startswith("linux"):
        rename = libc.renameat2
        rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        result = rename(-100, source, -100, destination, 2)  # AT_FDCWD and RENAME_EXCHANGE
    else:
        raise RuntimeError("atomic directory exchange unavailable")
    if result != 0:
        raise OSError(ctypes.get_errno(), "atomic directory exchange failed")


if __name__ == "__main__":
    exchange(*sys.argv[1:])
