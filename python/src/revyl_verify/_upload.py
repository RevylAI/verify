from __future__ import annotations

import base64
import stat
from pathlib import Path

from ._transport import Json, VerifyError

_MAX_UPLOAD_BYTES = 10 * 1024 * 1024
# The TypeScript and Go SDKs send the same types.
_MEDIA_TYPES = {
    ".csv": "text/csv",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".gif": "image/gif",
    ".html": "text/html",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".json": "application/json",
    ".mp3": "audio/mpeg",
    ".mp4": "video/mp4",
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".txt": "text/plain",
    ".webp": "image/webp",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".xml": "application/xml",
    ".zip": "application/zip",
}


def read_upload_file(path: str | Path) -> dict[str, Json]:
    if not isinstance(path, (str, Path)) or path == "":
        raise VerifyError("INVALID_ARGUMENT", "upload_file() takes the path of a local file.")
    file = Path(path)
    try:
        if not stat.S_ISREG(file.stat().st_mode):
            raise VerifyError(
                "INVALID_ARGUMENT", f"upload_file() takes a file, and {file} isn't one."
            )
        with file.open("rb") as source:
            content = source.read(_MAX_UPLOAD_BYTES + 1)
    except (OSError, ValueError) as error:
        raise VerifyError("INVALID_ARGUMENT", f"upload_file() can't read {file}.") from error
    if len(content) > _MAX_UPLOAD_BYTES:
        raise VerifyError(
            "INVALID_ARGUMENT",
            f"upload_file() takes a file of at most 10 MiB, and {file} is larger.",
        )
    return {
        "name": file.name,
        "media_type": _MEDIA_TYPES.get(file.suffix.lower(), "application/octet-stream"),
        "content_base64": base64.b64encode(content).decode("ascii"),
    }
