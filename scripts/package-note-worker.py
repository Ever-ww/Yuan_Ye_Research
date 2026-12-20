"""Fixed entry points for the portable Note runtime. No general script execution."""
import multiprocessing
import os
from pathlib import Path
import runpy
import sys


if __name__ == "__main__":
    multiprocessing.freeze_support()
    sys.dont_write_bytecode = True
    if len(sys.argv) == 3 and sys.argv[1] == "--mcp" and sys.argv[2].isdecimal():
        # The Orca Bot can start the stdio server from any working directory.
        sys.stdin.reconfigure(encoding="utf-8")
        sys.stdout.reconfigure(encoding="utf-8")
        sys.argv = ["xiaoji_mcp", sys.argv[2]]
        runpy.run_module("xiaoji_mcp", run_name="__main__")
    elif len(sys.argv) == 1 and os.environ.get("YY_NOTE_TOKEN") and os.environ.get("YY_NOTE_DATA"):
        import note.__main__ as service
        from worker_server import run_worker

        # NoteDiscovery resolves its assets relative to the top-level 'backend'
        # package. The original YY entry point lives one directory deeper.
        service.HERE = Path(sys._MEIPASS)
        run_worker("note", service.create_app)
    else:
        raise SystemExit("Start Note through YY-Research.")
