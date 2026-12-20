import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from deploy.update_daily_runner import update


class LauncherTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.launcher = self.root / 'run_daily.sh'
        self.runner = self.root / 'report_runner.py'
        self.source = Path(__file__).resolve().parents[1] / 'deploy/report_runner.py'
        (self.root / 'out').mkdir()
        self.preserved = ['index.py', 'daily_report.py', '.env', 'out/last_report_date.txt', 'out/today.xlsx']
        for name in self.preserved:
            (self.root / name).write_bytes(b'untouched')
        self.original = f'#!/bin/bash\nexec nice -n 10 "{self.root / ".venv/bin/python"}" "{self.root}/index.py"\n'
        self.launcher.write_bytes(self.original.encode())
        check = subprocess.run

        def validate(cmd, **kwargs):
            # Run only the two syntax checks against local interpreters.
            if cmd[0] == self.root / '.venv/bin/python':
                self.assertEqual(cmd[1:4], ['-I', '-B', '-c'])
                cmd[0] = sys.executable
            else:
                self.assertEqual(cmd, ['bash', '-n'])
                if os.name == 'nt':
                    cmd[0] = str(Path(shutil.which('git')).parents[1] / 'bin/bash.exe')
            return check(cmd, **kwargs)

        mock = patch('deploy.update_daily_runner.subprocess.run', side_effect=validate)
        mock.start()
        self.addCleanup(mock.stop)

    def test_switch_preserves_history_and_is_repeatable(self):
        update(self.root, self.source)
        update(self.root, self.source)
        self.assertIn('exec flock -n', self.launcher.read_text())
        self.assertEqual(self.runner.read_bytes(), self.source.read_bytes())
        self.assertEqual(len(list(self.root.glob('launcher-backup-*'))), 1)
        for name in self.preserved:
            self.assertEqual((self.root / name).read_bytes(), b'untouched')

    def test_unrecognized_launcher_is_left_alone(self):
        self.launcher.write_text('exec custom-command')
        with self.assertRaises(RuntimeError):
            update(self.root, self.source)
        self.assertFalse(self.runner.exists())
        self.assertEqual(self.launcher.read_text(), 'exec custom-command')

    def test_failure_restores_previous_files(self):
        self.runner.write_bytes(b'prior version')
        replace = os.replace
        def fail_switch(src, dst):
            if dst == self.launcher and not src.parent.name.startswith('launcher-backup-'):
                raise OSError('simulated switch failure')
            replace(src, dst)
        with patch('deploy.update_daily_runner.os.replace', side_effect=fail_switch):
            with self.assertRaises(OSError):
                update(self.root, self.source)
        self.assertEqual(self.runner.read_bytes(), b'prior version')
        self.assertEqual(self.launcher.read_bytes(), self.original.encode())
