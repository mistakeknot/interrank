#!/usr/bin/env bash
set -euo pipefail

# Keep both entry points on the same dependency, environment and argument path.
exec bash "$(dirname "${BASH_SOURCE[0]}")/launch-interrank.sh" "$@"
