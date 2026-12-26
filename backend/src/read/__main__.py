"""Run as a private subprocess of the YY workspace, never as a public API."""

import sys

from worker_server import run_worker

from .api import create_app


def _notify(event: str):
    # The first stdout line is reserved for the worker's ready handshake.
    # Wake the host only after commit. The durable cursor survives restarts.
    try:
        sys.stdout.write('{"event":"read.paper.' + event + '"}\n')
        sys.stdout.flush()
    except (OSError, ValueError):
        pass


def main():
    run_worker("read", lambda root, token: create_app(
        root, token, paper_created=lambda: _notify("created"), paper_restored=lambda: _notify("restored"),
    ))


if __name__ == "__main__":
    main()
