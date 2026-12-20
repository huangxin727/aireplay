"""Upgrade only the launcher of an installed ECS report. Never start the report."""

import os
from pathlib import Path
import shutil
import subprocess
import tempfile


def update(root: Path, source: Path) -> None:
    launcher = root / 'run_daily.sh'
    runner = root / 'report_runner.py'
    python = root / '.venv/bin/python'
    for path in (launcher, root / '.env', root / 'index.py', root / 'daily_report.py'):
        if not path.is_file() or path.is_symlink():
            raise RuntimeError(f'Missing or unexpected installation file: {path.name}')
    if not (root / 'out').is_dir() or runner.is_symlink():
        raise RuntimeError('Unexpected report installation layout')
    previous = launcher.read_text(encoding='utf-8')
    old = f'exec nice -n 10 "{python}" "{root}/index.py"'
    new = f'exec flock -n "{root}/out/report.lock" nice -n 10 "{python}" "{runner}"'
    commands = [line for line in previous.splitlines() if line.startswith('exec ')]
    if commands not in ([old], [new]):
        raise RuntimeError('Unrecognized launch command. No files changed.')
    desired = previous.replace(old, new)
    payload = source.read_bytes()
    subprocess.run([python, '-I', '-B', '-c', 'import sys;compile(sys.stdin.buffer.read(),"report_runner.py","exec")'],
                   input=payload, check=True)
    subprocess.run(['bash', '-n'], input=desired.encode(), check=True)
    if previous == desired and runner.is_file() and runner.read_bytes() == payload:
        print('Launcher and runner already current')
        return
    backup = Path(tempfile.mkdtemp(prefix='launcher-backup-', dir=root))
    shutil.copy2(launcher, backup / launcher.name)
    if runner.exists():
        shutil.copy2(runner, backup / runner.name)
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        staged = Path(tmp)
        (staged / runner.name).write_bytes(payload)
        (staged / launcher.name).write_bytes(desired.encode())
        (staged / launcher.name).chmod(0o700)
        try:
            os.replace(staged / runner.name, runner)
            os.replace(staged / launcher.name, launcher)
            if launcher.read_text(encoding='utf-8') != desired or runner.read_bytes() != payload:
                raise RuntimeError('Launcher verification failed')
        except Exception:
            os.replace(backup / launcher.name, launcher)
            if (backup / runner.name).exists():
                os.replace(backup / runner.name, runner)
            else:
                runner.unlink(missing_ok=True)
            raise
    print('Launcher backed up, installed and verified')


def main() -> None:
    import fcntl

    root = Path('/opt/spectrum-daily-report')
    if not shutil.which('flock'):
        raise RuntimeError('flock is required')
    subprocess.run(['systemctl', 'is-active', '--quiet', 'cron'], check=True)
    cron = subprocess.check_output(['crontab', '-l'], text=True)
    schedules = [line for line in cron.splitlines()
                 if not line.lstrip().startswith('#') and str(root / 'run_daily.sh') in line.split()]
    if len(schedules) != 1:
        raise RuntimeError('Expected one existing daily report schedule. No files changed.')
    with (root / 'out/report.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        state = root / 'out/last_report_date.txt'
        before = state.read_bytes() if state.exists() else None
        update(root, Path(__file__).with_name('report_runner.py'))
        if (state.read_bytes() if state.exists() else None) != before:
            raise RuntimeError('Report state changed during deployment')
        if subprocess.check_output(['crontab', '-l'], text=True) != cron:
            raise RuntimeError('Cron configuration changed during deployment')
        print('Cron active, one schedule verified. Last report date unchanged. No report invoked.')


if __name__ == '__main__':
    main()
