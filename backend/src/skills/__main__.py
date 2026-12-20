from worker_server import run_worker

from .api import create_app


def main():
    run_worker("skills", create_app)


if __name__ == "__main__":
    main()
