"""Fleet tests only (run-tests.sh puts this folder first on PYTHONPATH): shutil.disk_usage and
os.statvfs report 1 TB free, so a full disk on the host running the tests cannot fail them. update.apply refuses an
update when the backups volume lacks room, and most fleet tests call it; on December 24, 2026 the
release runner had 1.6 GB free and 28 of 91 fleet tests failed the macOS 1.3.31 release before
signing. Tests of the refusal itself still patch disk_usage with their own numbers, which replaces
this one for the test."""
import collections
import os
import shutil

_Usage = collections.namedtuple('usage', 'total used free')
_ROOMY = 1 << 40


def _roomy_disk_usage(path):
    shutil._real_disk_usage(path)  # A missing path still raises, as it would on a real disk.
    return _Usage(2 * _ROOMY, _ROOMY, _ROOMY)


def _roomy_statvfs(path):
    real = os._real_statvfs(path)
    blocks = _ROOMY // real.f_frsize
    return os.statvfs_result((real.f_bsize, real.f_frsize, 2 * blocks, blocks, blocks,
                              real.f_files, real.f_ffree, real.f_favail, real.f_flag, real.f_namemax))


shutil._real_disk_usage = shutil.disk_usage
shutil.disk_usage = _roomy_disk_usage
os._real_statvfs = os.statvfs
os.statvfs = _roomy_statvfs
