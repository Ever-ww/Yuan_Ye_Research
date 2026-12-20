"""Services share the packaged Python runtime, in separate processes."""
import sys

if __name__ == "__main__":
    if sys.argv[1:] == ["--write"]:
        from write.__main__ import main
    elif sys.argv[1:] == ["--skills"]:
        from skills.__main__ import main
    else:
        from read.__main__ import main
    main()
