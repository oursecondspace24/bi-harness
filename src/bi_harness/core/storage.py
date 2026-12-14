"""Replace files only after the new content has been written completely."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Any

from bi_harness.core.errors import HarnessError


class RevisionConflict(HarnessError):
    status_code = 409
    code = "REVISION_CONFLICT"


def fingerprint(obj: Any) -> str:
    raw = (
        obj
        if isinstance(obj, bytes)
        else json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    )
    return hashlib.sha256(raw).hexdigest()


def replace_text(path: Path, text: str) -> None:
    with NamedTemporaryFile(dir=path.parent, prefix=".bih-tmp-", delete=False) as f:
        tmp = Path(f.name)
        try:
            f.write(text.encode("utf-8"))
            f.flush()
            if path.exists():
                os.chmod(tmp, path.stat().st_mode & 0o777)
            f.close()
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)


def replace_json(path: Path, value: Any) -> None:
    replace_text(path, json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False))
