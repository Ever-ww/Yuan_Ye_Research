"""First-party read-only skill. A turn receives a location, never a copy of the vault."""
import os
from pathlib import Path

from .orca_bridge import _source_root

NAME = "yy-note-read"
SKILL = _source_root() / "yy" / "skills" / NAME / "SKILL.md"


def reader():
    root = os.environ.get("YY_NOTE_DATA")
    if not root or not Path(root).is_absolute() or not SKILL.is_file():
        return None
    return {"name": NAME, "file": str(SKILL), "vault": root}
