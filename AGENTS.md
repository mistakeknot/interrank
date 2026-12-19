# interrank — Agent Guide

Follow Demarch root `AGENTS.md` for global policy. This file defines local module workflow.

## Scope

`interrank` is a read-only MCP plugin that queries AgMoDB snapshot data. It should never query Neon directly.

## Local Commands

```bash
pnpm install
pnpm build
pnpm test
pnpm mcp
```

## Rules

- Keep tool output JSON-only on stdout; write logs to stderr.
- Keep the default MCP surface on the 4-tool `core` profile (`recommend_model`, `resolve_routing_name`, `compare_models`, `domain_leaderboard`); expose all 15 tools only via explicit `--profile full` / `INTERRANK_MCP_PROFILE=full` (strict fail-closed validation).
- Preserve snapshot compatibility with AgMoDB release assets.
- Treat unknown metric/benchmark keys as explicit tool errors.
