"""run-tests.sh gives every fleet test fixtures/roomy-disk first on PYTHONPATH, so a host with a
full disk cannot fail update.apply's room check in a test (the macOS 1.3.31 release, December 24,
2026: 28 of 91 fleet tests failed with 1.6 GB free). A test of the refusal patches its own numbers."""
import os
import pathlib
import shutil
import sys
import unittest
from unittest import mock

HERE = pathlib.Path(__file__).resolve().parent
ROOMY = HERE / 'fixtures' / 'roomy-disk'


class RoomyDisk(unittest.TestCase):
    def test_runner_puts_roomy_disk_first(self):
        script = (HERE / 'run-tests.sh').read_text()
        self.assertIn('export PYTHONPATH="$HERE/fixtures/roomy-disk${PYTHONPATH:+:$PYTHONPATH}"', script)

    def test_disk_usage_reports_a_terabyte_free(self):
        if str(ROOMY) not in os.environ.get('PYTHONPATH', '').split(os.pathsep):
            self.skipTest('run through run-tests.sh')
        self.assertGreaterEqual(shutil.disk_usage(str(HERE)).free, 1 << 40)
        with self.assertRaises(OSError):
            shutil.disk_usage(str(HERE / 'no-such-folder'))

    def test_backup_room_check_passes_on_a_full_host(self):
        if str(ROOMY) not in os.environ.get('PYTHONPATH', '').split(os.pathsep):
            self.skipTest('run through run-tests.sh')
        sys.path.insert(0, str(HERE))
        import state_backup
        full = os.statvfs_result((4096, 4096, 1 << 28, 1, 1, 1, 1, 1, 0, 255))
        with mock.patch.object(os, 'statvfs', return_value=full):
            self.assertGreaterEqual(state_backup._free(HERE)[1], 1 << 40)

    def test_statvfs_reports_a_terabyte_free(self):
        if str(ROOMY) not in os.environ.get('PYTHONPATH', '').split(os.pathsep):
            self.skipTest('run through run-tests.sh')
        sys.path.insert(0, str(HERE))
        import kept_lines
        self.assertGreaterEqual(kept_lines.available_disk(HERE), 1 << 40)

    def test_a_refusal_test_still_sets_its_own_numbers(self):
        sys.path.insert(0, str(HERE))
        import state_backup
        usage = shutil.disk_usage(str(HERE))
        short = type(usage)(usage.total, usage.total, 1 << 20) if hasattr(type(usage), '_fields') else None
        with mock.patch.object(state_backup.shutil, 'disk_usage', return_value=short):
            needed, free = 3 << 30, state_backup._free(HERE)[1]
            with self.assertRaisesRegex(AssertionError, 'Not enough free disk space'):
                state_backup.refuse_short_backup(needed, free)


if __name__ == '__main__':
    unittest.main()
