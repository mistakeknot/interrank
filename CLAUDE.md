# interrank

Snapshot-backed AgMoDB ranking MCP server.

## Build & Test

```bash
cd interverse/interrank
pnpm install
pnpm build
pnpm test
```

## Run MCP Server

```bash
pnpm mcp
```

### Optional Runtime Flags

- `--profile core|full` (default `core`: 4 tools — `recommend_model`, `resolve_routing_name`, `compare_models`, `domain_leaderboard`; `full`: all 15 tools; overrides `INTERRANK_MCP_PROFILE`)
- `--snapshot-path /path/to/agmodb-snapshot.json.gz`
- `--snapshot-url https://.../agmodb-snapshot.json.gz`
- `--snapshot-repo mistakeknot/agmodb --snapshot-tag data-snapshot-latest --snapshot-asset agmodb-snapshot.json.gz`
- `--refresh-ms 300000`

### Profile Env Var

- `INTERRANK_MCP_PROFILE` — exact case-sensitive `core` (default) or `full`; invalid values fail closed unless overridden by `--profile`.

### Snapshot Auth

The default `https://agmodb.com/api/v1/snapshot` source is public. If you
explicitly override it with the private AgMoDB GitHub release, provide one of:
- `AGMODB_GITHUB_TOKEN`
- `GITHUB_TOKEN`
- `GH_TOKEN`

## Architecture

- `src/index.ts` — MCP server and tool handlers
- `src/load.ts` — snapshot load/decompress/index/sort helpers
- `src/types.ts` — snapshot schema types
- `.claude-plugin/plugin.json` — Claude plugin manifest
- `scripts/launch-interrank.sh` — plugin launcher
