"""用离线替身模拟外部日报脚本先写日期、再推送的调用顺序。"""

import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


FAKE_REPORT = """
import os, sys
from pathlib import Path

if __file__.endswith('daily_report.py'):
    assert '--no-push' in sys.argv and 'WECOM_WEBHOOK' not in os.environ
else:
    assert os.environ['WECOM_WEBHOOK'] == 'offline-stub'
out = Path(os.environ['REPORT_OUT_DIR'])
out.mkdir(exist_ok=True)
(out / 'generated.txt').write_text('test')
state = Path(os.environ['REPORT_STATE_FILE'])
assert not state.exists() or state.read_text() == '2026-12-18'
if os.environ['CASE'] == 'empty':
    sys.exit(0)
state.write_text('2026-12-17' if os.environ['CASE'] == 'old' else '2026-12-19')
if os.environ['CASE'] == 'failed':
    sys.exit(2)
"""


class ReportRunnerTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.state = self.root / 'out' / 'last_report_date.txt'
        self.state.parent.mkdir()
        self.state.write_text('2026-12-18')
        shutil.copy(Path(__file__).resolve().parents[1] / 'deploy' / 'report_runner.py', self.root)
        for name in ('index.py', 'daily_report.py'):
            (self.root / name).write_text(FAKE_REPORT, encoding='utf-8')

    def execute(self, case='normal', dry=False, webhook='offline-stub'):
        env = dict(os.environ, REPORT_STATE_FILE=str(self.state), REPORT_OUT_DIR=str(self.state.parent),
                   WECOM_WEBHOOK=webhook, CASE=case)
        cmd = [sys.executable, 'report_runner.py']
        if dry:
            cmd.append('--dry-run')
        return subprocess.run(cmd, env=env, cwd=self.root, timeout=10).returncode

    def test_dry_run_isolates_state_and_reports(self):
        self.assertEqual(self.execute(dry=True), 0)
        self.assertEqual(self.state.read_text(), '2026-12-18')
        self.assertFalse((self.state.parent / 'generated.txt').exists())

    def test_failed_delivery_can_retry(self):
        self.assertEqual(self.execute('failed'), 2)
        self.assertEqual(self.state.read_text(), '2026-12-18')
        self.assertEqual(self.execute(), 0)
        self.assertEqual(self.state.read_text(), '2026-12-19')

    def test_missing_webhook_and_no_data_do_not_advance(self):
        self.assertEqual(self.execute(webhook=''), 0)
        self.assertEqual(self.execute('empty'), 0)
        self.assertEqual(self.state.read_text(), '2026-12-18')

    def test_historical_report_does_not_rewind(self):
        self.assertEqual(self.execute('old'), 0)
        self.assertEqual(self.state.read_text(), '2026-12-18')

    def test_first_run_only_creates_state_on_success(self):
        self.state.unlink()
        self.assertEqual(self.execute('failed'), 2)
        self.assertFalse(self.state.exists())
        self.assertEqual(self.execute(), 0)
        self.assertEqual(self.state.read_text(), '2026-12-19')


if __name__ == '__main__':
    unittest.main()
