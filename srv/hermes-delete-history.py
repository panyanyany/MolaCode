"""调用 Hermes 自己的存储 API，按完整 ID 删除；不自行维护其数据库 schema。"""
import json
import os
import re
import sys
from pathlib import Path

from hermes_state import SessionDB

ids = json.loads(sys.argv[1])
if not isinstance(ids, list) or any(not isinstance(sid, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", sid) for sid in ids):
    raise ValueError("Invalid Hermes session IDs")
home = Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes")
sessions = home / "sessions"
db = SessionDB()
try:
    for sid in ids:
        db.delete_session(sid, sessions_dir=sessions)
        # 原生 API 已不存在记录时也清理遗留文件；权限错误不得被吞掉或报告成功。
        for file in [sessions / f"{sid}.json", sessions / f"{sid}.jsonl", sessions / f"session_{sid}.json",
                     *sessions.glob(f"request_dump_{sid}_*.json")]:
            file.unlink(missing_ok=True)
finally:
    db.close()
