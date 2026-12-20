"""ECS 日报入口。外部分析包在推送前写日期，因此先把它的写入隔离到临时目录。"""

import argparse
import os
import subprocess
import sys
import tempfile
from datetime import date
from pathlib import Path


def run(dry_run: bool) -> int:
    root = Path(__file__).resolve().parent
    state = Path(os.environ["REPORT_STATE_FILE"]).resolve()
    push = not dry_run and bool(os.environ.get("WECOM_WEBHOOK", "").strip())
    if push:
        state.parent.mkdir(parents=True, exist_ok=True)
    # 正式运行的临时文件和状态文件必须在同一文件系统，以便原子替换。
    with tempfile.TemporaryDirectory(prefix="report-", dir=state.parent if push else None) as tmp:
        pending = Path(tmp) / "date.txt"
        previous = state.read_text(encoding="utf-8").strip() if state.exists() else ""
        if previous:
            date.fromisoformat(previous)
            pending.write_text(previous, encoding="utf-8")
        env = dict(os.environ, REPORT_STATE_FILE=str(pending))
        if dry_run:
            env["REPORT_OUT_DIR"] = tmp
        if push:
            # 保留云函数入口原有的失败告警和零会话处理。
            command = [sys.executable, "index.py"]
        else:
            env.pop("WECOM_WEBHOOK", None)
            command = [sys.executable, "daily_report.py", "--no-push"]
            if dry_run:
                command.append("--dry-run")
        result = subprocess.run(command, env=env, cwd=root, stdin=subprocess.DEVNULL)
        if result.returncode or not push or not pending.exists():
            return result.returncode
        delivered = date.fromisoformat(pending.read_text(encoding="utf-8").strip())
        if not previous or delivered > date.fromisoformat(previous):
            os.replace(pending, state)
        return 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true")
    raise SystemExit(run(parser.parse_args().dry_run))
