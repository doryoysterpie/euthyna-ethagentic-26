"""Publish a staged directory only if its destination does not exist."""
import ctypes
import errno
import os
import sys


def publish(source, destination):
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == "darwin":
        rename = libc.renamex_np
        rename.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
        result = rename(source, destination, 4)  # RENAME_EXCL
    elif sys.platform.startswith("linux"):
        rename = libc.renameat2
        rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int,
                           ctypes.c_char_p, ctypes.c_uint]
        result = rename(-100, source, -100, destination, 1)  # AT_FDCWD, RENAME_NOREPLACE
    else:
        return 1
    if result == 0:
        return 0
    return errno.EEXIST if ctypes.get_errno() in (errno.EEXIST, errno.ENOTEMPTY) else 1


if __name__ == "__main__":
    sys.exit(publish(*map(os.fsencode, sys.argv[1:])))
