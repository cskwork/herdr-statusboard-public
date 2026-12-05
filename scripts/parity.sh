#!/bin/bash
# The baseline and fixture driver need Python. The Rust binary does not.
set -euo pipefail
ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec python3 "$ROOT/tests/parity/compare.py" "$@"
