#!/usr/bin/env sh
# Run from source on Linux (needs python3 with tkinter: sudo apt install python3-tk)
set -e
cd "$(dirname "$0")/.."
[ -d .venv ] || python3 -m venv .venv
.venv/bin/pip install -q -r requirements.txt
exec .venv/bin/python -m nxcloud "$@"
