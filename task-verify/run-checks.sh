#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
# Optional: point at an existing order file instead of generating the fixture.
#   ORDER_FILE=/path/to/orders.html bash task-verify/run-checks.sh
exec node task-verify/acceptance.mjs "$@"
