import io
import json
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from deploy import daily_review as review


class ReviewTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.keys = dict(QIYU_APP_KEY='fake-key', QIYU_APP_SECRET='fake-secret')
        self.folder = self.root / 'drafts/daily-review'
        self.day = '2026-12-23'
        self.file = self.folder / (self.day + '.json')

    def test_credentials(self):
        p = self.root / 'report.env'
        p.write_text('WECOM_WEBHOOK=private\nQIYU_APP_KEY=fake-key\nQIYU_APP_SECRET="fake-secret"\n')
        self.assertEqual(review.credentials([p]), self.keys)
        p.write_text('QIYU_APP_KEY=fake-key\n')
        with self.assertRaises(RuntimeError):
            review.credentials([p])
        config = lambda: dict(appKey='fake-key', appSecret='fake-secret', webhook='excluded')
        self.assertEqual(review.credentials([p], config), self.keys)
        p.write_text('QIYU_APP_KEY=env-key\nQIYU_APP_SECRET=env-secret\n')
        self.assertEqual(review.credentials([p], lambda: self.fail('must prefer env'))['QIYU_APP_KEY'], 'env-key')

    def test_install_is_idempotent_and_isolated(self):
        with patch.object(review, 'ENTRY', self.root/'script.py'), patch.object(review, 'UNITS', self.root), \
                patch.object(subprocess, 'run') as run:
            review.install()
            review.install()
            self.assertEqual(len(list(self.root.glob('*.timer'))), 1)
            self.assertIn('00:15:00 Asia/Shanghai', (self.root/(review.NAME+'.timer')).read_text())
            self.assertIn('yesterday', (self.root/(review.NAME+'.service')).read_text())
            self.assertNotIn('report_runner', str(run.call_args_list))

    def test_worker(self):
        def simulate(cmd, **kwargs):
            self.assertIn('--all', cmd)
            self.assertNotIn('fake-secret', str(cmd))
            self.assertEqual(kwargs['env']['QIYU_APP_KEY'], self.keys['QIYU_APP_KEY'])
            self.assertIn(self.day, cmd)
            self.assertIn('/archive:ro', ' '.join(cmd))
            self.file.write_text(json.dumps(dict(scope='全组', date=self.day, selected=3,
                                                  skipped=1, cases=[dict(daily={})])))
            return subprocess.CompletedProcess(cmd, 0, stdout=b'private visitor text')
        (self.root/'data').mkdir()
        (self.root/'data/console-records.db').touch()
        with patch.object(review, 'ROOT', self.root), patch.object(subprocess, 'check_output', return_value='test'), \
                patch.object(subprocess, 'run', side_effect=simulate), redirect_stdout(io.StringIO()) as out:
            self.assertTrue(review.collect(self.day, self.keys))
            self.assertNotIn('private', out.getvalue())
            self.file.write_text(json.dumps(dict(scope='指定坐席')))
            with self.assertRaisesRegex(RuntimeError, 'another scope'):
                review.collect(self.day, self.keys)

    def test_failed_import_preserves_report(self):
        self.folder.mkdir(parents=True)
        original = json.dumps(dict(scope='全组'))
        self.file.write_text(original)
        with patch.object(review, 'ROOT', self.root), patch.object(subprocess, 'check_output', return_value='test'), \
                patch.object(subprocess, 'run', return_value=subprocess.CompletedProcess([], 1, stderr=b'private')):
            with self.assertRaisesRegex(RuntimeError, 'exit code 1'):
                review.collect(self.day, self.keys)
        self.assertEqual(self.file.read_text(), original)
