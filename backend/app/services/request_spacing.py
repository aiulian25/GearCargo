"""Keep requests to an outside service apart in time, across every process of this server, without Redis.

Audit N-08: the reverse lookup spaced its requests to Nominatim with a Redis key. With no Redis client
nothing spaced them, in one worker or across workers. Here the time of the last request is kept in a file
in the folder every process shares, and read and replaced under a lock on that file.
"""
from contextlib import contextmanager
import fcntl
import os
import time

from app.services.restore_transaction import state_root

STAMP_FILE_NAME = 'last-request-{name}.stamp'
STAMP_FILE_MODE = 0o600
STAMP_FOLDER_MODE = 0o700
STAMP_READ_BYTES = 32
NANOSECONDS_PER_MILLISECOND = 1_000_000


def _now_milliseconds():
    return time.time_ns() // NANOSECONDS_PER_MILLISECOND


@contextmanager
def _locked_stamp(name):
    """The stamp file of `name`, held by this caller alone until the block ends.

    flock belongs to the opened file, so each call opens its own: callers in one process then exclude
    each other too.
    """
    folder = state_root()
    folder.mkdir(parents=True, exist_ok=True, mode=STAMP_FOLDER_MODE)
    descriptor = os.open(folder / STAMP_FILE_NAME.format(name=name), os.O_CREAT | os.O_RDWR, STAMP_FILE_MODE)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        yield descriptor
    finally:
        os.close(descriptor)


def _last_claim(descriptor):
    try:
        return int(os.pread(descriptor, STAMP_READ_BYTES, 0))
    except ValueError:
        return None  # never claimed, or not a time: nothing to wait for


def claim(name, minimum_interval_milliseconds):
    """True when no request for `name` was claimed in the last interval; this one then holds it.

    False means another request holds the interval, in this process or another: the caller must not send.
    """
    with _locked_stamp(name) as descriptor:
        now = _now_milliseconds()
        last = _last_claim(descriptor)
        # A claim ahead of the clock (the clock was set back) is not waited for: the wait could be years.
        held = last is not None and 0 <= now - last < minimum_interval_milliseconds
        if held:
            return False
        os.ftruncate(descriptor, 0)
        os.pwrite(descriptor, str(now).encode(), 0)
        return True
