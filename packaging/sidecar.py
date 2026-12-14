"""Standalone backend entry. No dependency on system Python or the development checkout."""

import multiprocessing
import runpy
import sys

if __name__ == "__main__":
    multiprocessing.freeze_support()
    if sys.argv[1:2] == ["--bootstrap"]:
        from bi_harness.sandbox._bootstrap import main

        raise SystemExit(main())
    if sys.argv[1:2] == ["--script"]:
        runpy.run_path(sys.argv[2], run_name="__main__")
    else:
        from bi_harness.cli.main import app

        app()
