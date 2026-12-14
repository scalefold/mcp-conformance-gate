#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
action_dir=$(cd -- "$script_dir/.." && pwd)

mode="${INPUT_MODE:-applicability}"
server_command="${INPUT_SERVER_COMMAND:-}"
server_url="${INPUT_SERVER_URL:-}"
server_path="${INPUT_SERVER_PATH:-/mcp}"
server_identity="${INPUT_SERVER_IDENTITY:-}"
requirements="${INPUT_REQUIREMENTS:-2026-07-28}"
manifest="${INPUT_MANIFEST:-}"
classification="${INPUT_CLASSIFICATION:-}"
baseline="${INPUT_BASELINE:-}"
pending_manifest="${INPUT_PENDING_MANIFEST:-}"
pending_classifications="${INPUT_PENDING_CLASSIFICATIONS:-}"
output_dir="${INPUT_RESULTS_DIR:-}"
readiness_timeout="${INPUT_READINESS_TIMEOUT:-30}"
server_timeout="${INPUT_SERVER_TIMEOUT:-900}"
skip_npm_ci="${INPUT_SKIP_NPM_CI:-false}"

usage() {
  cat >&2 <<'USAGE'
Usage: run.sh [options]
  --mode applicability|expected-failures   Gate mode (default: applicability)
  --server-command CMD                     Command to start the MCP HTTP server (receives PORT, MCP_CONFORMANCE_PORT, MCP_CONFORMANCE_HOST)
  --server-url URL                         URL of an already-running MCP HTTP server (mutually exclusive with --server-command)
  --server-path PATH                       HTTP path when using --server-command (default: /mcp)
  --server-identity TEXT                   Server identity recorded in run metadata
  --requirements DATE                      MCP conformance requirements date (default: 2026-07-28)
  --manifest PATH                          Pinned scenario manifest (default: manifests/<requirements>-server.txt)
  --classification PATH                    Applicability classification JSON (required for mode=applicability)
  --baseline PATH                          Expected-failures baseline JSON (optional for mode=expected-failures)
  --pending-manifest PATH                  Pending scenarios manifest (optional for mode=expected-failures)
  --pending-classifications PATH           Pending classifications JSON (optional for mode=expected-failures)
  --results-dir PATH                       Output directory for artifacts and reports
  --readiness-timeout SECONDS              Max seconds to wait for server/discover readiness (default: 30)
  --server-timeout SECONDS                 Max seconds for conformance server run (default: 900)
  --skip-npm-ci                            Skip npm ci (for pre-installed environments)
USAGE
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode) mode="$2"; shift 2 ;;
    --server-command) server_command="$2"; shift 2 ;;
    --server-url) server_url="$2"; shift 2 ;;
    --server-path) server_path="$2"; shift 2 ;;
    --server-identity) server_identity="$2"; shift 2 ;;
    --requirements) requirements="$2"; shift 2 ;;
    --manifest) manifest="$2"; shift 2 ;;
    --classification) classification="$2"; shift 2 ;;
    --baseline) baseline="$2"; shift 2 ;;
    --pending-manifest) pending_manifest="$2"; shift 2 ;;
    --pending-classifications) pending_classifications="$2"; shift 2 ;;
    --results-dir) output_dir="$2"; shift 2 ;;
    --readiness-timeout) readiness_timeout="$2"; shift 2 ;;
    --server-timeout) server_timeout="$2"; shift 2 ;;
    --skip-npm-ci) skip_npm_ci="true"; shift ;;
    -h|--help) usage ;;
    *) echo "error: unknown argument: $1" >&2; usage ;;
  esac
done

if [[ "$mode" != "applicability" && "$mode" != "expected-failures" ]]; then
  echo "error: --mode must be 'applicability' or 'expected-failures', got '$mode'" >&2
  exit 2
fi

if [[ -n "$server_command" && -n "$server_url" ]]; then
  echo "error: specify either --server-command or --server-url, not both" >&2
  exit 2
fi

if [[ -z "$server_command" && -z "$server_url" ]]; then
  echo "error: one of --server-command or --server-url is required" >&2
  exit 2
fi

if [[ "$mode" == "applicability" && -z "$classification" ]]; then
  echo "error: --classification is required when --mode is 'applicability'" >&2
  exit 2
fi

if [[ -z "$manifest" ]]; then
  manifest="$action_dir/manifests/${requirements}-server.txt"
fi

if [[ ! -f "$manifest" ]]; then
  echo "error: manifest file not found: $manifest" >&2
  exit 2
fi

if [[ -z "$output_dir" ]]; then
  output_dir="${RUNNER_TEMP:-/tmp}/mcp-conformance-gate-$(date -u +%Y%m%dT%H%M%SZ)-$$"
fi
mkdir -p "$output_dir"

runner="$action_dir/node_modules/.bin/conformance"
manifest_check="$script_dir/manifest_check.mjs"
readiness_check="$script_dir/readiness_check.mjs"
compare_application="$script_dir/compare_application.mjs"
compare_results="$script_dir/compare_results.mjs"

phase='init'
server_pid=''
managed_port=''

write_gh_output() {
  local key="$1" value="$2"
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    {
      printf '%s<<EOF_MCP_GATE\n' "$key"
      printf '%s\n' "$value"
      printf 'EOF_MCP_GATE\n'
    } >> "$GITHUB_OUTPUT"
  fi
}

cleanup() {
  local prior_status=$?
  trap - EXIT
  if [[ -n "$server_pid" ]]; then
    kill -- "-$server_pid" 2>/dev/null || kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  if [[ -n "$managed_port" ]]; then
    local port_open=yes
    for _ in {1..20}; do
      if ! (exec 3<>"/dev/tcp/127.0.0.1/$managed_port") 2>/dev/null; then
        port_open=''
        break
      fi
      sleep 0.1
    done
    if [[ -n "$port_open" ]]; then
      echo "error: server port $managed_port remains open after cleanup" | tee "$output_dir/cleanup-error.txt" >&2
      prior_status=1
    fi
  fi
  exit "$prior_status"
}
trap cleanup EXIT

pick_port() {
  node -e '
    const net = require("node:net");
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => console.log(addr.port));
    });
  '
}

phase='metadata'
node_major=$(node --version | sed 's/^v\([0-9]*\).*/\1/')
if [[ "$node_major" -lt 22 ]]; then
  echo "error: mcp-conformance-gate requires Node >= 22, found $(node --version)" >&2
  exit 2
fi

printf '%s\n' "$(date -u +%FT%TZ)" > "$output_dir/run-date-utc.txt"
if git rev-parse HEAD >/dev/null 2>&1; then
  git rev-parse HEAD > "$output_dir/server-commit.txt"
  git status --porcelain --untracked-files=all > "$output_dir/working-tree-status.txt"
else
  printf 'unknown\n' > "$output_dir/server-commit.txt"
  : > "$output_dir/working-tree-status.txt"
fi
node --version > "$output_dir/node-version.txt"
npm --version > "$output_dir/npm-version.txt"
if [[ -n "$server_identity" ]]; then
  printf '%s\n' "$server_identity" > "$output_dir/server-identity.txt"
elif [[ -n "$server_command" ]]; then
  printf '%s\n' "$server_command" > "$output_dir/server-identity.txt"
else
  printf '%s\n' "$server_url" > "$output_dir/server-identity.txt"
fi

if [[ "$skip_npm_ci" != "true" ]]; then
  phase='npm-install'
  timeout 300 npm ci --prefix "$action_dir" --ignore-scripts --no-audit --no-fund \
    > "$output_dir/npm-ci.stdout" 2> "$output_dir/npm-ci.stderr"
fi

if [[ ! -x "$runner" ]]; then
  echo "error: conformance runner not found at $runner" >&2
  exit 2
fi

phase='runner-list'
"$runner" --version > "$output_dir/runner-version.txt"
timeout 60 "$runner" list --server --requirements "$requirements" \
  > "$output_dir/runner-list.stdout" 2> "$output_dir/runner-list.stderr"

phase='manifest-validation'
node "$manifest_check" --manifest "$manifest" --list-output "$output_dir/runner-list.stdout"

phase='server-startup'
if [[ -n "$server_command" ]]; then
  managed_port=$(pick_port)
  server_path="/${server_path#/}"
  server_url="http://127.0.0.1:${managed_port}${server_path}"
  printf '%s\n' "$server_url" > "$output_dir/server-url.txt"
  setsid env \
    PORT="$managed_port" \
    MCP_CONFORMANCE_PORT="$managed_port" \
    MCP_CONFORMANCE_HOST="127.0.0.1" \
    bash -c "$server_command" \
    > "$output_dir/server.stdout" 2> "$output_dir/server.stderr" &
  server_pid=$!
else
  printf '%s\n' "$server_url" > "$output_dir/server-url.txt"
fi

max_attempts=$(( readiness_timeout * 10 ))
if (( max_attempts < 1 )); then max_attempts=1; fi

for ((attempt = 0; attempt < max_attempts; attempt++)); do
  if [[ -n "$server_pid" ]] && ! kill -0 "$server_pid" 2>/dev/null; then
    echo "error: server exited before becoming ready; see $output_dir/server.stderr" >&2
    exit 1
  fi
  status=$(curl --silent --show-error --max-time 2 \
    -o "$output_dir/readiness-response.json" -w '%{http_code}' \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -H "MCP-Protocol-Version: $requirements" \
    -H 'Mcp-Method: server/discover' \
    --data "{\"jsonrpc\":\"2.0\",\"id\":\"readiness\",\"method\":\"server/discover\",\"params\":{\"_meta\":{\"io.modelcontextprotocol/protocolVersion\":\"$requirements\",\"io.modelcontextprotocol/clientCapabilities\":{}}}}" \
    "$server_url" 2> "$output_dir/readiness.stderr" || true)
  if [[ "$status" == 200 ]] && node "$readiness_check" --response "$output_dir/readiness-response.json"; then
    break
  fi
  if (( attempt == max_attempts - 1 )); then
    echo "error: server/discover readiness failed after ${readiness_timeout}s; HTTP status ${status:-none}" >&2
    exit 1
  fi
  sleep 0.1
done

phase='runner-run'
if [[ "$mode" == "applicability" ]]; then
  results_subdir="$output_dir/results"
  cmd_file="$output_dir/runner-command.txt"
  stdout_file="$output_dir/runner.stdout"
  stderr_file="$output_dir/runner.stderr"
  exit_file="$output_dir/runner.exit-code"
  report_file="$output_dir/application-report.json"
else
  results_subdir="$output_dir/required"
  cmd_file="$output_dir/required-command.txt"
  stdout_file="$output_dir/required.stdout"
  stderr_file="$output_dir/required.stderr"
  exit_file="$output_dir/required.exit-code"
  report_file="$output_dir/required-report.json"
fi

printf '%q ' "$runner" server --url "$server_url" --requirements "$requirements" --output-dir "$results_subdir" > "$cmd_file"
printf '\n' >> "$cmd_file"
mkdir -p "$results_subdir"

set +e
timeout --signal=TERM --kill-after=10 "$server_timeout" \
  "$runner" server --url "$server_url" --requirements "$requirements" --output-dir "$results_subdir" \
  > "$stdout_file" 2> "$stderr_file"
runner_exit=$?
set -e
printf '%s\n' "$runner_exit" > "$exit_file"

phase='comparison'
summary=''
gate_exit=0

if [[ "$mode" == "applicability" ]]; then
  set +e
  summary=$(node "$compare_application" \
    --manifest "$manifest" \
    --classification "$classification" \
    --list-output "$output_dir/runner-list.stdout" \
    --results "$results_subdir" \
    --stdout "$stdout_file" \
    --exit-code "$exit_file" \
    --report "$report_file")
  gate_exit=$?
  set -e
else
  compare_args=(
    --mode required
    --manifest "$manifest"
    --list-output "$output_dir/runner-list.stdout"
    --results "$results_subdir"
    --stdout "$stdout_file"
    --exit-code "$exit_file"
    --report "$report_file"
  )
  if [[ -n "$baseline" ]]; then
    compare_args+=(--baseline "$baseline")
  fi
  set +e
  summary=$(node "$compare_results" "${compare_args[@]}")
  gate_exit=$?
  set -e

  if [[ -n "$pending_manifest" ]]; then
    mkdir -p "$output_dir/pending"
    while IFS= read -r scenario || [[ -n "$scenario" ]]; do
      trimmed="${scenario#"${scenario%%[![:space:]]*}"}"
      trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"
      if [[ -z "$trimmed" || "$scenario" == \#* ]]; then
        continue
      fi
      mkdir -p "$output_dir/pending/$trimmed"
      set +e
      timeout --signal=TERM --kill-after=10 120 \
        "$runner" server --url "$server_url" --scenario "$trimmed" --output-dir "$output_dir/pending/$trimmed" \
        > "$output_dir/pending/$trimmed.stdout" 2> "$output_dir/pending/$trimmed.stderr"
      pending_exit=$?
      set -e
      printf '%s\n' "$pending_exit" > "$output_dir/pending/$trimmed.exit-code"
    done < "$pending_manifest"

    pending_args=(
      --mode pending
      --manifest "$pending_manifest"
      --results "$output_dir/pending"
      --report "$output_dir/pending-report.json"
    )
    if [[ -n "$pending_classifications" ]]; then
      pending_args+=(--pending-classifications "$pending_classifications")
    fi
    set +e
    pending_summary=$(node "$compare_results" "${pending_args[@]}")
    pending_gate_exit=$?
    set -e
    if [[ -n "$pending_summary" ]]; then
      echo "$pending_summary"
    fi
    if [[ "$pending_gate_exit" -ne 0 ]]; then
      gate_exit=$pending_gate_exit
    fi
  fi
fi

if [[ -n "$summary" ]]; then
  echo "$summary"
fi

gate_status='fail'
if [[ "$gate_exit" -eq 0 ]]; then
  gate_status='pass'
fi

write_gh_output "gate" "$gate_status"
write_gh_output "report-path" "$report_file"
write_gh_output "results-dir" "$output_dir"
write_gh_output "summary" "$summary"

if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  {
    echo "### MCP Conformance Gate (\`$mode\`)"
    echo ""
    echo "- **Gate:** \`$gate_status\`"
    echo "- **Requirements:** \`$requirements\`"
    if [[ -n "$summary" ]]; then
      echo "- **Summary:** \`$summary\`"
    fi
    echo "- **Report:** \`$report_file\`"
  } >> "$GITHUB_STEP_SUMMARY"
fi

exit "$gate_exit"
