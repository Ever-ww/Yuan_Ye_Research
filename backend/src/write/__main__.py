"""Run as a private subprocess of the YY workspace, never as a public API."""

from worker_server import run_worker

from .api import create_app


def main():
    run_worker("write", create_app)


if __name__ == "__main__":
    main()
