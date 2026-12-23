"""只向本机父进程输出七鱼导出，禁止输出任务凭据和原文到日志。"""
import contextlib
import io
import json
import sys
from fetch_sessions import APP_KEY, APP_SECRET, export_range, parse_files


def main():
    if not APP_KEY or not APP_SECRET:
        raise SystemExit("missing credentials")
    with contextlib.redirect_stdout(io.StringIO()):
        files = export_range(int(sys.argv[1]), int(sys.argv[2]))
        if not all(name in files for name in ("session.txt", "message.txt")):
            raise ValueError("incomplete export")
        sessions, messages = parse_files(files)
    sys.stdout.buffer.write(json.dumps(dict(sessions=sessions, messages=messages),
                                       ensure_ascii=False).encode("utf-8"))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        raise SystemExit("export failed") from None
