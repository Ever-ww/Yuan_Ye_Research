"""Run as a private subprocess of the YY workspace, never as a public API."""

import sys

from worker_server import run_worker

from .api import create_app


def _notify_import():
    # The first stdout line is reserved for the worker's ready handshake.
    # Only a committed upload can send this wake-up. The host reads the
    # durable cursor after restarts, so a closed pipe never fails the upload.
    try:
        sys.stdout.write('{"event":"read.paper.created"}\n')
        sys.stdout.flush()
    except (OSError, ValueError):
        pass


def main():
    run_worker("read", lambda root, token: create_app(root, token, paper_created=_notify_import))


if __name__ == "__main__":
    main()
