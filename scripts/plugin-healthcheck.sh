#!/usr/bin/env bash
# Plugin health check for the key-rotator / model-budget-monitor stack.
#
# Verifies three layers:
#   1. the global opencode config uses the plugin key this opencode major expects
#      (1.x -> "plugin", 2.x -> "plugins"),
#   2. every plugin is reachable (1.x: listed in the config plugin array;
#      2.x: auto-discovered from ~/.config/opencode/plugins/),
#   3. every plugin actually loads at runtime: its /tmp log grows after a fresh
#      `opencode debug config` and contains a load marker
#      (v1: "fetch patched OK", v2: "v2 hooks registered").
#
# Exit 0 = all green. Non-zero = at least one FAIL. Overridable env:
#   OPENCODE_CONFIG           path to opencode.json
#   OLLAMA_KEY_ROTATOR_LOG    log path (default /tmp/ollama-key-rotator.log)
#   OLLAMA_MODEL_BUDGET_LOG   log path
#   OPENROUTER_KEY_ROTATOR_LOG log path
set -uo pipefail

CONFIG="${OPENCODE_CONFIG:-$HOME/.config/opencode/opencode.json}"
PLUGINS=(
  "ollama-key-rotator"
  "ollama-model-budget-monitor"
  "openrouter-key-rotator"
)
declare -A LOGFOR=(
  [ollama-key-rotator]="${OLLAMA_KEY_ROTATOR_LOG:-/tmp/ollama-key-rotator.log}"
  [ollama-model-budget-monitor]="${OLLAMA_MODEL_BUDGET_LOG:-/tmp/ollama-model-budget-monitor.log}"
  [openrouter-key-rotator]="${OPENROUTER_KEY_ROTATOR_LOG:-/tmp/openrouter-key-rotator.log}"
)

pass=0
fail=0
ok()   { printf '  \033[32mPASS\033[0m %s\n' "$1"; pass=$((pass + 1)); }
bad()  { printf '  \033[31mFAIL\033[0m %s\n' "$1"; fail=$((fail + 1)); }
info() { printf '  ---- %s\n' "$1"; }

echo "=== opencode plugin health check ==="

if ! command -v opencode >/dev/null 2>&1; then
  echo "opencode not found on PATH" >&2
  exit 2
fi

ver="$(opencode --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)"
major="${ver%%.*}"
[ -z "${major:-}" ] && major=1
echo "opencode version: ${ver:-unknown} (major=$major)"

if [ "$major" -ge 2 ]; then want_key="plugins"; else want_key="plugin"; fi
other_key=$([ "$want_key" = "plugin" ] && echo "plugins" || echo "plugin")
echo "expected config key: \"$want_key\""

echo
echo "--- config: $CONFIG"
if [ ! -f "$CONFIG" ]; then
  bad "config file not found"
else
  res="$(python3 - "$CONFIG" "$want_key" "$other_key" "${PLUGINS[@]}" <<'PY'
import json, sys
try:
    cfg = json.load(open(sys.argv[1]))
except Exception as e:
    print("PARSE_FAIL " + str(e)); sys.exit(0)
want, other = sys.argv[2], sys.argv[3]
plugins = sys.argv[4:]
lst = cfg.get(want)
if isinstance(lst, list):
    print("KEY_OK %d" % len(lst))
elif want in cfg:
    print("KEY_OK 1")
else:
    print("KEY_MISSING")
if other in cfg:
    print("OTHER_PRESENT")
for p in plugins:
    found = isinstance(lst, list) and any(p in str(x) for x in lst)
    print("PLUGIN %s %s" % ("OK" if found else "MISSING", p))
PY
)"
  if printf '%s' "$res" | grep -q '^PARSE_FAIL'; then
    bad "config JSON parse failed: ${res#PARSE_FAIL }"
  else
    while IFS= read -r line; do
      [ -z "$line" ] && continue
      set -- $line
      case "$1" in
        KEY_OK)       ok "config key \"$want_key\" present ($2 entries)" ;;
        KEY_MISSING)  bad "config key \"$want_key\" MISSING for opencode $major.x" ;;
        OTHER_PRESENT) info "note: \"$other_key\" also present (ignored by opencode $major.x)" ;;
        PLUGIN)
          if [ "$2" = OK ]; then
            ok "listed in config: $3"
          elif [ "$major" -ge 2 ]; then
            info "not listed (v2 auto-discovers ~/.config/opencode/plugins/): $3"
          else
            bad "NOT listed in config: $3"
          fi ;;
      esac
    done <<< "$res"
  fi
fi

echo
echo "--- runtime load check (fresh 'opencode debug config')"
declare -A pre
for p in "${PLUGINS[@]}"; do
  f="${LOGFOR[$p]}"
  pre[$p]=0
  [ -f "$f" ] && pre[$p]=$(wc -c < "$f")
done

opencode debug config >/dev/null 2>&1

for p in "${PLUGINS[@]}"; do
  f="${LOGFOR[$p]}"
  if [ ! -f "$f" ]; then
    bad "$p: log $f not created (module never loaded)"
    continue
  fi
  now=$(wc -c < "$f")
  if [ "$now" -le "${pre[$p]}" ]; then
    bad "$p: log did not grow on reload (plugin not loaded)"
    continue
  fi
  if grep -q "fetch patched OK" "$f"; then
    ok "$p: loaded + fetch patched, v1 (log +$((now - pre[$p])) bytes)"
  elif grep -q "v2 hooks registered" "$f"; then
    ok "$p: loaded + v2 hooks registered (log +$((now - pre[$p])) bytes)"
  elif grep -q "need >=" "$f"; then
    info "$p: loaded but <2 keys present (add keys)"
  else
    bad "$p: reloaded but no load marker ('fetch patched OK' / 'v2 hooks registered')"
  fi
done

echo
if [ "$fail" -eq 0 ]; then
  printf 'RESULT: \033[32mall %d checks passed\033[0m\n' "$pass"
  exit 0
else
  printf 'RESULT: \033[31m%d failed\033[0m, %d passed\n' "$fail" "$pass"
  exit 1
fi
