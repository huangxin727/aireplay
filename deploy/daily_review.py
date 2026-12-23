"""ECS 每日复盘。仅向临时容器提供七鱼导出凭据，不执行企微日报。"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

BEIJING = timezone(timedelta(hours=8))
ROOT = Path('/opt/crm-aireqlay')
REPORT = Path('/opt/spectrum-daily-report')
ENTRY = ROOT / 'deploy/daily_review.py'
UNITS = Path('/etc/systemd/system')
NAME = 'guangpu-daily-review'
CONTAINER = 'guangpu-ai-rpa'
KEYS = ('QIYU_APP_KEY', 'QIYU_APP_SECRET')

SERVICE = f"""[Unit]
Description=Guangpu Qiyu daily review
After=docker.service network-online.target

[Service]
Type=oneshot
UMask=0077
Nice=10
TimeoutStartSec=20min
ExecStart=/usr/bin/python3 -I -B {ENTRY} yesterday
"""
TIMER = """[Unit]
Description=Guangpu daily conversation review at 00:15 Beijing time

[Timer]
OnCalendar=*-*-* 00:15:00 Asia/Shanghai
AccuracySec=1s
Persistent=true

[Install]
WantedBy=timers.target
"""


def credentials(paths, report_config=None):
    for path in paths:
        if not path.is_file():
            continue
        values = {}
        for line in path.read_text(encoding='utf-8-sig').splitlines():
            key, _, val = line.partition('=')
            if key.strip() in KEYS:
                values[key.strip()] = val.strip().strip("'\"")
        if all(values.get(k) for k in KEYS):
            return values
    if report_config:
        config = report_config()
        values = {key: str(config.get(name) or '').strip()
                  for key, name in zip(KEYS, ('appKey', 'appSecret'))}
        if all(values.values()):
            return values
    raise RuntimeError('Missing Qiyu export credentials on ECS')


def installed_config():
    # 与云端日报的导出客户端共用配置，不运行日报入口，不读取或复制企微 Webhook。
    venv = REPORT / '.venv'
    if Path(sys.prefix).resolve() != venv.resolve():
        python = str(venv / 'bin/python')
        if Path(sys.executable) == Path(python):
            raise RuntimeError('Report virtual environment is unavailable')
        os.execv(python, [python, '-I', '-B', str(Path(__file__).resolve()), *sys.argv[1:]])
    sys.path.insert(0, str(REPORT))
    try:
        from auto_refund_risk import CONFIG
    except Exception:
        raise RuntimeError('Could not load the installed Qiyu client configuration') from None
    return CONFIG


def replace(path, content, mode):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as fp:
        fp.write(content)
    temp = Path(fp.name)
    try:
        temp.chmod(mode)
        temp.replace(path)
    finally:
        if temp.exists():
            temp.unlink()


def install():
    replace(ENTRY, Path(__file__).read_bytes(), 0o700)
    for suffix, body in [('service', SERVICE), ('timer', TIMER)]:
        replace(UNITS / (NAME + '.' + suffix), body.encode(), 0o644)
    subprocess.run(['systemctl', 'daemon-reload'], check=True)
    subprocess.run(['systemctl', 'enable', '--now', NAME + '.timer'], check=True)


def schedule_status():
    timer = NAME + '.timer'
    for action in ('is-enabled', 'is-active'):
        subprocess.run(['systemctl', action, '--quiet', timer], check=True)
    due = subprocess.check_output(['systemctl', 'show', timer, '-p', 'NextElapseUSecRealtime', '--value'], text=True).strip()
    if not due or due == 'n/a':
        raise RuntimeError('Timer next run unavailable')
    print('REVIEW_TIMER active, all staff, Beijing 00:15, next:', due, flush=True)


def collect(day, keys):
    # 使用正在运行的客服版本，限制批处理内存和 CPU，不占用在线坐席的容器配额。
    image = subprocess.check_output(['docker', 'inspect', '-f', '{{.Image}}', CONTAINER], text=True).strip()
    folder = ROOT / 'drafts/daily-review'
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    output = folder / (day + '.json')
    if output.exists() and json.loads(output.read_text(encoding='utf-8')).get('scope') != '全组':
        raise RuntimeError('Existing review has another scope, refusing overwrite')
    cmd = ['docker', 'run', '--rm', '--init', '--memory=384m', '--cpus=0.5', '--entrypoint', 'node',
           '--env', KEYS[0], '--env', KEYS[1], '-v', f'{folder}:/app/drafts/daily-review']
    archive = ROOT / 'data/console-records.db'
    if archive.is_file():
        cmd += ['-v', f'{archive.parent}:/archive:ro']
    cmd += [image, '--max-old-space-size=220', 'dist/learning/importDaily.js', '--date', day, '--all']
    if archive.is_file():
        cmd += ['--archive', '/archive/console-records.db', '--optional-archive']
    # 不转发程序的 stdout/stderr，云端日志只记录汇总数字。
    result = subprocess.run(cmd, env=dict(os.environ, **keys), capture_output=True, timeout=1100)
    if result.returncode:
        err = result.stderr.decode(errors='replace')
        if '没有可复盘的记录' in err:
            print('REVIEW_EMPTY', day, 'previous reports retained')
            return False
        if '七鱼导出失败' in err:
            raise RuntimeError('Qiyu export unavailable, check credentials and connectivity')
        raise RuntimeError('Review worker failed, exit code ' + str(result.returncode))
    report = json.loads(output.read_text(encoding='utf-8'))
    if report.get('scope') != '全组' or report.get('date') != day or not report.get('cases'):
        raise RuntimeError('Unexpected report format')
    output.chmod(0o600)
    matched = sum(any(row.get('found') for row in case['daily'].get('archive', [])) for case in report['cases'])
    print('REVIEW_READY', day, 'selected', int(report['selected']), 'groups', len(report['cases']),
          'archive_matches', matched, 'skipped', int(report['skipped']), flush=True)
    return True


# 只在容器内部验证登录、跳转和渲染后的日期，不把页面或认证信息传回 Actions。
VERIFY = r"""
const user=process.env.CONSOLE_AUTH_USER||'admin';
const password=process.env.CONSOLE_AUTH_PASSWORD;
if(!password)throw Error('Console authentication required');
const headers={Authorization:'Basic '+Buffer.from(user+':'+password).toString('base64')};
const base='http://127.0.0.1:3000';
const start=await fetch(base+'/quality/daily',{headers,redirect:'manual'});
const path=start.headers.get('location');
if(start.status!==302||path!=='/desk/quality/cases?day=latest')throw Error('Review redirect failed '+start.status);
for(let i=0;i<9;i++){
  const res=await fetch(base+path,{headers,redirect:'error'});
  if(!res.ok)throw Error('Review page failed '+res.status);
  const html=await res.text();
  const data=JSON.parse(html.split('const data=')[1].split(', el=id=>')[0]);
  if(!process.argv[2] || (data.day?.date===process.argv[2] && data.day.scope==='全组' && data.cases.length>0)){
    console.log('REVIEW_PAGE OK',data.day?.date||'empty','groups',data.cases.length);
    process.exit(0);
  }
  await new Promise(done=>setTimeout(done,9000));
}
throw Error('Latest review date not visible');
"""


def verify(day=None):
    cmd = ['docker', 'exec', '-i', CONTAINER, 'node', '--input-type=module', '-']
    result = subprocess.run(cmd + ([day] if day else []), input=VERIFY, capture_output=True, text=True, timeout=200)
    if result.returncode or not result.stdout.startswith('REVIEW_PAGE OK'):
        raise RuntimeError('Review page verification failed')
    print(result.stdout.strip())


def main():
    import fcntl
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['install', 'today', 'yesterday', 'status'])
    action = parser.parse_args().action
    if action == 'status':
        schedule_status()
        verify()
        return
    keys = credentials([REPORT / '.env', ROOT / '.env.cloud'], installed_config)
    with (ROOT / 'drafts/.daily-review.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if action == 'install':
            install()
            schedule_status()
        day = (datetime.now(BEIJING).date() - timedelta(days=int(action == 'yesterday'))).isoformat()
        ready = collect(day, keys)
        if action != 'yesterday':
            verify(day if ready else None)


if __name__ == '__main__':
    main()
