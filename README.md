# Alephrank

Snapshot-backed MCP server for querying AgMoDB models and benchmark metadata without direct Neon reads.

## Upgrading from Interrank

Existing installs need no configuration changes. Alephrank is the display name.
The package, plugin, MCP server ID and tool namespace remain `interrank`.
Use one launcher per client. Registering both creates a duplicate tool set.

For a new manual setup, run `bash scripts/launch-alephrank.sh` or
`pnpm --silent alephrank`. The original `scripts/launch-interrank.sh` and
`pnpm mcp` commands still work. Both launchers accept the same snapshot
arguments and return the same decision packets. Hosts that show only IDs
will continue to display `interrank`.

## What It Does

- Loads AgMoDB's public JSON snapshot by default, with URL, GitHub release, and local-file overrides.
- Serves read-only ranking and lookup tools over MCP stdio.
- Caches snapshot in memory and auto-refreshes on interval.

## MCP Tools

By default, the MCP server runs in the **`core` profile (4 tools)** to keep
Claude-facing tool-schema overhead small. Pass `--profile full` (or
`--profile=full`) or set `INTERRANK_MCP_PROFILE=full` to expose all 15 tools
over MCP. Profile matching is strict and case-sensitive (`core` or `full`
only; invalid values fail closed). All 15 tool handlers remain directly
importable and callable via `createToolHandlers` in `src/index.ts`.

### Default Core Profile (`--profile core`, 4 tools)

- `recommend_model` — return an `agmodb.decision-packet.v1` as validated
  `structuredContent`, with a concise JSON text summary for older clients.
- `resolve_routing_name` — resolve a routing alias or variant to an AgMoDB family/route.
- `compare_models` — compare 2–10 models across a benchmark matrix and composites.
- `domain_leaderboard` — rank models by an AgMoBench domain (`overall`, `reasoning`, `coding`, `math`, `agentic`, `robustness`).

### Opt-In Full Profile (`--profile full` / `INTERRANK_MCP_PROFILE=full`, +11 tools)

- `snapshot_info` — show snapshot lineage, schema/policy versions, and source.
- `refresh_snapshot` — force a source refresh.
- `list_models` — search and sort the model catalog.
- `get_model` — return one model with all metrics and prediction flags.
- `list_benchmarks` — search complete benchmark descriptions and caveats.
- `recommend_benchmarks` — map a natural-language task to relevant evals.
- `leaderboard` — rank by any metric.
- `benchmark_leaderboard` — rank by benchmark key or slug.
- `cost_leaderboard` — rank benchmark performance per dollar.
- `routing_compare` — compare routing families.
- `list_model_families` — enumerate routing-level families.

### Decision Packet

`recommend_model` accepts free-form task text and hard constraints:

```json
{
  "task": "Review and fix bugs in a large TypeScript monorepo",
  "constraints": {
    "providers": ["Anthropic", "OpenAI"],
    "maxBlendedPricePerMillion": 6,
    "minOutputTokensPerSecond": 60,
    "maxTimeToFirstTokenSeconds": 1,
    "minContextWindow": 100000,
    "requireOpenWeight": false,
    "allowPredicted": true
  },
  "limit": 3
}
```

The packet includes stable model-level route identity, authoritative variant
when the snapshot has one, an explicit unresolved-harness boundary, cost,
latency, evidence source/caveats, observed versus predicted labels,
coverage-based uncertainty, freshness, alternatives, catalog digest, and the
next discriminating eval. The tool is annotated read-only, non-destructive, and
idempotent. Legacy `budget` and `provider` inputs remain accepted and are
translated into canonical hard constraints.

AgMoDB snapshot v3 supplies the full contract, policy, digest, open-weight,
freshness, and variant fields. v2 snapshots remain readable; missing identity
and openness fields fall back conservatively rather than being inferred.

## Local Run

```bash
cd interverse/interrank
pnpm install
pnpm mcp
```

Optional args:

```bash
pnpm mcp --profile core   # default: 4 core tools
pnpm mcp --profile full   # opt-in: all 15 tools (also works with `pnpm alephrank` and launcher scripts)
pnpm mcp --snapshot-url https://.../agmodb-snapshot.json.gz
pnpm mcp --snapshot-path /absolute/path/agmodb-snapshot.json.gz
pnpm mcp --snapshot-repo mistakeknot/agmodb --snapshot-tag data-snapshot-latest --snapshot-asset agmodb-snapshot.json.gz
pnpm mcp --refresh-ms 300000
```

## Plugin Wiring

The plugin manifest points at `scripts/launch-interrank.sh`, which auto-installs dependencies (if needed) and launches `pnpm mcp`.

## Data Source

Default snapshot source is AgMoDB's public, cacheable v3 endpoint:

- URL: `https://agmodb.com/api/v1/snapshot`
- Authentication: none

The GitHub release flags remain available as an explicit override. Because
AgMoDB's source repository is private, that override requires a token with
access to the repository.

Override with env vars:

- `INTERRANK_MCP_PROFILE` (`core` default = 4 tools, `full` = all 15 tools; strict case-sensitive match, CLI `--profile` takes precedence)
- `AGMODB_SNAPSHOT_PATH`
- `AGMODB_SNAPSHOT_URL`
- `AGMODB_SNAPSHOT_REPOSITORY`
- `AGMODB_SNAPSHOT_TAG`
- `AGMODB_SNAPSHOT_ASSET`
- `AGMODB_GITHUB_TOKEN` (or `GITHUB_TOKEN` / `GH_TOKEN` for private GitHub release overrides)
- `AGMODB_SNAPSHOT_REFRESH_MS`
