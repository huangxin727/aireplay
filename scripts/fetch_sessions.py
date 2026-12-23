#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""从七鱼开放接口拉取会话数据（独立脚本，只用标准库，自动读取项目根目录 .env）

用法：
    python scripts/fetch_sessions.py --date=2026-12-07
    python scripts/fetch_sessions.py --start=2026-12-01 --end=2026-12-07
    python scripts/fetch_sessions.py --date=2026-12-07 --out=./sessions_data
"""

import argparse
import datetime
import hashlib
import io
import json
import os
import shutil
import tempfile
import time
import urllib.error
import urllib.request
import zipfile

BASE_URL = "https://qiyukf.com/openapi"
MAX_BATCH_DAYS = 2
POLL_TIMES = 60
POLL_INTERVAL = 10


def load_dotenv(path=".env"):
    if not os.path.exists(path):
        return
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k, v = k.strip(), v.strip()
            if k and k not in os.environ:
                os.environ[k] = v


load_dotenv(".env")
APP_KEY = os.environ.get("QIYU_APP_KEY", "").strip()
APP_SECRET = os.environ.get("QIYU_APP_SECRET", "").strip()


def _sign(body=""):
    ts = str(int(time.time()))
    md5 = hashlib.md5(body.encode("utf-8")).hexdigest().lower()
    checksum = hashlib.sha1((APP_SECRET + md5 + ts).encode("utf-8")).hexdigest()
    return ts, checksum


def api_post(path, data=None):
    body = json.dumps(data) if data else ""
    ts, checksum = _sign(body)
    url = f"{BASE_URL}{path}?appKey={APP_KEY}&time={ts}&checksum={checksum}"
    req = urllib.request.Request(
        url,
        data=body.encode("utf-8") if body else None,
        method="POST",
    )
    req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        return {"code": e.code, "message": str(e)}
    except Exception as e:
        return {"code": -1, "message": str(e)}


def export_range(start_ms, end_ms, raw_dir=None):
    data = {"start": start_ms, "end": end_ms}
    resp = api_post("/export/session", data)
    if resp.get("code") != 200:
        raise RuntimeError(f"创建导出任务失败: {resp}")
    key = resp["message"]
    print(f"  建任务成功 key={key}")

    url = None
    for i in range(POLL_TIMES):
        time.sleep(POLL_INTERVAL)
        resp = api_post("/export/session/check", {"key": key})
        code = resp.get("code")
        if code == 200:
            url = resp["message"]
            break
        if code == 14403:
            print(f"  处理中… ({i + 1}/{POLL_TIMES})")
            continue
        raise RuntimeError(f"查询导出状态失败: {resp}")

    if not url:
        raise RuntimeError("轮询超时，导出未完成")

    print("  下载中…")
    with urllib.request.urlopen(url, timeout=120) as resp:
        zip_bytes = resp.read()

    if raw_dir is None:
        # 每日复盘只在内存中读取两份导出，避免落盘原始聊天与附件地址。
        with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
            return {os.path.basename(n): zf.read(n, pwd=APP_KEY[:12].encode()).decode("utf-8-sig")
                    for n in zf.namelist() if os.path.basename(n) in ("session.txt", "message.txt")}

    tmp_zip = tempfile.NamedTemporaryFile(suffix=".zip", delete=False)
    tmp_zip.write(zip_bytes)
    tmp_zip.close()

    extract_dir = tempfile.mkdtemp()
    password = APP_KEY[:12]
    with zipfile.ZipFile(tmp_zip.name, "r") as zf:
        zf.extractall(extract_dir, pwd=bytes(password, "utf-8"))
    os.unlink(tmp_zip.name)

    files = {}
    os.makedirs(raw_dir, exist_ok=True)
    for root, _, fnames in os.walk(extract_dir):
        for fname in fnames:
            if not fname.endswith(".txt"):
                continue
            src = os.path.join(root, fname)
            with open(src, "r", encoding="utf-8") as f:
                content = f.read()
            files[fname] = content
            with open(os.path.join(raw_dir, fname), "w", encoding="utf-8") as f:
                f.write(content)
    shutil.rmtree(extract_dir, ignore_errors=True)
    return files


def parse_files(files):
    sessions, messages = {}, {}

    for line in (files.get("session.txt") or "").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        sid = str(obj.get("sessionId") or obj.get("id") or "")
        if sid:
            sessions[sid] = obj

    for line in (files.get("message.txt") or "").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        sid = str(obj.get("sessionId") or "")
        if sid:
            messages.setdefault(sid, []).append(obj)

    return sessions, messages


def date_range(start, end):
    d = start
    while d <= end:
        yield d
        d += datetime.timedelta(days=1)


def main():
    if not APP_KEY or not APP_SECRET:
        raise SystemExit("缺少 QIYU_APP_KEY 或 QIYU_APP_SECRET，请先在 .env 中配置")

    ap = argparse.ArgumentParser(description="从七鱼接口拉取会话数据")
    ap.add_argument("--date", help="单个日期 2026-12-07")
    ap.add_argument("--start", help="起始日期（含）")
    ap.add_argument("--end", help="结束日期（含）")
    ap.add_argument("--out", default="./sessions_data", help="输出目录")
    ap.add_argument("--reverse", action="store_true", help="按时间倒序从最新日期往旧日期拉取")
    ap.add_argument("--force", action="store_true", help="强制重新拉取已存在的日期文件")
    args = ap.parse_args()

    if args.date:
        start = end = datetime.datetime.strptime(args.date, "%Y-%m-%d").date()
    elif args.start and args.end:
        start = datetime.datetime.strptime(args.start, "%Y-%m-%d").date()
        end = datetime.datetime.strptime(args.end, "%Y-%m-%d").date()
    else:
        ap.error("请给 --date，或同时给 --start 和 --end")

    os.makedirs(args.out, exist_ok=True)
    day_list = list(date_range(start, end))
    batches = [day_list[i:i + MAX_BATCH_DAYS] for i in range(0, len(day_list), MAX_BATCH_DAYS)]
    if args.reverse:
        batches.reverse()

    for batch in batches:
        b_start, b_end = batch[0], batch[-1]
        start_ms = int(datetime.datetime.combine(b_start, datetime.time.min).timestamp() * 1000)
        end_ms = int(datetime.datetime.combine(b_end, datetime.time.max).timestamp() * 1000)
        tag = b_start.strftime("%m%d")
        sess_path = os.path.join(args.out, f"session_{tag}.json")
        msg_path = os.path.join(args.out, f"message_{tag}.json")

        if not args.force and os.path.exists(sess_path) and os.path.exists(msg_path):
            print(f"[{b_start} ~ {b_end}] 已存在 ({sess_path})，自动跳过")
            continue

        print(f"[{b_start} ~ {b_end}] 开始导出")
        files = export_range(start_ms, end_ms, os.path.join(args.out, f"raw_{tag}"))
        sessions, messages = parse_files(files)

        with open(sess_path, "w", encoding="utf-8") as f:
            json.dump(sessions, f, ensure_ascii=False, indent=2)
        with open(msg_path, "w", encoding="utf-8") as f:
            json.dump(messages, f, ensure_ascii=False, indent=2)

        print(f"  会话 {len(sessions)} 条，消息 {sum(len(v) for v in messages.values())} 条")
        print(f"  → {sess_path}")
        print(f"  → {msg_path}")

    print("全部完成")


if __name__ == "__main__":
    main()
