#!/usr/bin/env bash
# Probe which plugin intercepts a request for a given provider/model.
#
# Sends ONE prompt through opencode using the given model, then prints only the
# new lines each plugin appended to its /tmp log, so you can see the
# interception trigger without the logs being noisy
# (v1: "intercepted:" / v2: "http.request ... key=").
#
# Usage:
#   request-probe.sh <provider>/<model> ["prompt"]
#   request-probe.sh ollama-cloud/gemma4:31b-cloud
#   request-probe.sh openrouter/google/gemma-4-31b-it:free
#
# Exit 0 = interception observed. 1 = no interception (domain not matched).
set -uo pipefail

MODEL="${1:?usage: request-probe.sh provider/model [prompt]}"
PROMPT="${2:-Reply with exactly: PONG}"
LOGS=(
  /tmp/ollama-key-rotator.log
  /tmp/ollama-model-budget-monitor.log
  /tmp/openrouter-key-rotator.log
)
declare -A off
for f in "${LOGS[@]}"; do
  off[$f]=0
  [ -f "$f" ] && off[$f]=$(wc -c < "$f")
done

echo "== probe: $MODEL =="
opencode run -m "$MODEL" "$PROMPT" >/tmp/request-probe.out 2>&1
echo "opencode exit=$?  (full output: /tmp/request-probe.out)"
echo

hit=0
for f in "${LOGS[@]}"; do
  if [ ! -f "$f" ]; then
    echo "[$f] absent (plugin not loaded?)"
    continue
  fi
  now=$(wc -c < "$f")
  new=$((now - off[$f]))
  if [ "$new" -gt 0 ]; then
    echo "--- $f  (+$new bytes) ---"
    tail -c +$((off[$f] + 1)) "$f"
    echo
    if tail -c +$((off[$f] + 1)) "$f" | grep -Eq 'intercepted:|http\.request .*key='; then
      hit=1
    fi
  fi
done

if [ "$hit" -eq 1 ]; then
  echo "RESULT: interception observed"
  exit 0
else
  echo "RESULT: NO interception — the request never hit a patched domain."
  echo "        Expected baseURLs: https://ollama.com/v1  |  https://openrouter.ai/api/v1"
  echo "        A request via agnes/opencode provider will (correctly) show nothing here."
  exit 1
fi
