# mcp-conformance-gate

Fail-closed GitHub Action and standalone runner for the official
[`@modelcontextprotocol/conformance`](https://www.npmjs.com/package/@modelcontextprotocol/conformance)
HTTP server suite.

## Why this exists

Running the official MCP conformance suite raw against a real production MCP
server often produces noisy failures: the suite tests every optional MCP
capability (audio tools, prompts, resources, elicitation, sampling, etc.) and
expects fixture-specific tool names.

`mcp-conformance-gate` wraps the official runner with a **fail-closed gate**:

1. **Supply-chain isolation:** `@modelcontextprotocol/conformance` and its npm
   dependency tree live here — pinned with `package-lock.json` and installed
   with `npm ci --ignore-scripts` — so your MCP server repository does not need
   a `package-lock.json` or npm Dependabot noise.
2. **Pinned manifest verification:** Before starting your server, the gate
   verifies that `conformance list --server --requirements <date>` matches the
   pinned manifest exactly (no silent scenario additions, removals, or parser
   drift).
3. **Two fail-closed scoring modes:**
   - **`applicability`** *(default)*: Scores every check in every scenario
     against a per-check classification JSON (`applicable`,
     `fixture-declaration`, `absent-feature`, `oracle-parity`,
     `port-divergence`). Any unexpected status, missing/extra check ID,
     duplicate JSON key, runner version drift, or applicable check failure fails
     the gate.
   - **`expected-failures`**: Scores scored scenarios against an optional
     expected-failures baseline JSON (and optional pending scenarios). Any
     unexpected failure, changed failed check ID, stale baseline entry (a
     scenario that now passes!), or runner crash fails the gate.
4. **Zero runtime dependencies beyond Node >= 22:** All comparators and checks
   are plain Node.js ESM modules using only `node:*` built-ins, so the action
   works for MCP servers in any language (OCaml, Go, Rust, Python, TypeScript,
   etc.).

## Quick start (GitHub Actions)

### Applicability mode (recommended for application servers)

```yaml
name: MCP Conformance

on:
  schedule:
    - cron: '0 6 * * 1'
  workflow_dispatch:

permissions:
  contents: read

jobs:
  conformance:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      # Build your MCP server here...

      - name: Run MCP conformance gate
        id: gate
        uses: scalefold/mcp-conformance-gate@<pinned-commit-sha>
        with:
          mode: applicability
          server-command: './my-mcp-server --http --port "$PORT"'
          classification: test/conformance/application-classification-2026-07-28-server.json
          requirements: '2026-07-28'

      - name: Upload conformance report
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: mcp-conformance-report
          path: ${{ steps.gate.outputs.results-dir }}
```

### Expected-failures mode (for protocol fixtures or full-surface servers)

```yaml
      - name: Run MCP conformance gate (fixture)
        uses: scalefold/mcp-conformance-gate@<pinned-commit-sha>
        with:
          mode: expected-failures
          server-command: './my-fixture --port "$PORT"'
          baseline: test/conformance/expected-failures-2026-07-28-server.json
          requirements: '2026-07-28'
```

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `mode` | No | `applicability` | `applicability` or `expected-failures`. |
| `server-command` | One of `server-command` or `server-url` | `''` | Shell command to start your HTTP MCP server. Receives `PORT`, `MCP_CONFORMANCE_PORT`, and `MCP_CONFORMANCE_HOST=127.0.0.1`. Terminated cleanly on exit. |
| `server-url` | One of `server-command` or `server-url` | `''` | URL of an already-running MCP HTTP server. |
| `server-path` | No | `/mcp` | Path appended to `http://127.0.0.1:$PORT` when `server-command` is set. |
| `server-identity` | No | `''` | Human-readable server identity recorded in run metadata. |
| `requirements` | No | `2026-07-28` | MCP conformance requirements date. |
| `manifest` | No | `manifests/<requirements>-server.txt` | Path to pinned scenario manifest. |
| `classification` | When `mode: applicability` | `''` | Path to applicability classification JSON. |
| `baseline` | No | `''` | Path to expected-failures baseline JSON (`mode: expected-failures`). |
| `pending-manifest` | No | `''` | Path to pending scenarios manifest (`mode: expected-failures`). |
| `pending-classifications` | No | `''` | Path to pending classifications JSON (`mode: expected-failures`). |
| `results-dir` | No | Temp dir under `RUNNER_TEMP` | Directory for artifacts and JSON reports. |
| `readiness-timeout` | No | `30` | Max seconds to wait for `server/discover` JSON-RPC 2.0 readiness. |
| `server-timeout` | No | `900` | Max seconds for the conformance runner invocation. |

## Outputs

| Output | Description |
| --- | --- |
| `gate` | `pass` or `fail`. |
| `report-path` | Path to `application-report.json` or `required-report.json`. |
| `results-dir` | Path to the full run artifact directory. |
| `summary` | One-line summary of the gate result. |

## Requirements

- Node.js `>= 22` (pre-installed on GitHub-hosted `ubuntu-latest` runners).
- `curl`, `bash`, and `timeout` (GNU coreutils).

## Standalone usage

```bash
./src/run.sh \
  --mode applicability \
  --server-command './my-mcp-server --http --port "$PORT"' \
  --classification path/to/classification.json
```

## Development

```bash
npm test
```

## License

Apache-2.0. See [`LICENSE`](LICENSE) and [`UPSTREAM-LICENSE.md`](UPSTREAM-LICENSE.md).
