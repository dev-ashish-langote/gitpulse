#!/usr/bin/env bash
# Deprecated in v0.2: kept so existing custom hook configurations keep working.
# hooks.json now calls gitpulse-hook.mjs directly, which also works on Windows without bash/curl.
exec node "$(dirname "$0")/gitpulse-hook.mjs"
