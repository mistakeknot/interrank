import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, test } from "vitest";
import {
  ALL_TOOL_NAMES,
  CORE_TOOL_NAMES,
  DEFAULT_MCP_PROFILE,
  DEFERRED_TOOL_NAMES,
  MCP_INSTRUCTIONS_CORE,
  MCP_INSTRUCTIONS_FULL,
  SnapshotStore,
  VALID_MCP_PROFILES,
  createInterrankServer,
  createToolHandlers,
  getToolNamesForProfile,
  parseProfileArg,
  resolveMcpProfile,
} from "./index.js";

const SNAPSHOT_PATH = resolve("agmodb-snapshot.json.gz");

const EXPECTED_CORE_TOOLS = [
  "recommend_model",
  "resolve_routing_name",
  "compare_models",
  "domain_leaderboard",
] as const;

const EXPECTED_ALL_TOOLS = [
  "snapshot_info",
  "refresh_snapshot",
  "list_models",
  "get_model",
  "list_benchmarks",
  "recommend_benchmarks",
  "recommend_model",
  "leaderboard",
  "benchmark_leaderboard",
  "compare_models",
  "domain_leaderboard",
  "cost_leaderboard",
  "resolve_routing_name",
  "routing_compare",
  "list_model_families",
] as const;

async function withLiveClient<T>(
  options: {
    launcher?: "launch-interrank.sh" | "launch-alephrank.sh";
    extraArgs?: string[];
    env?: Record<string, string | undefined>;
  },
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ name: "mcp-surface-test", version: "1" });
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k !== "INTERRANK_MCP_PROFILE") {
      env[k] = v;
    }
  }
  env.AGMODB_GITHUB_TOKEN = "offline-fixture";
  if (options.env) {
    for (const [k, v] of Object.entries(options.env)) {
      if (v === undefined) {
        delete env[k];
      } else {
        env[k] = v;
      }
    }
  }

  const transport = new StdioClientTransport({
    command: "bash",
    args: [
      resolve("scripts", options.launcher ?? "launch-interrank.sh"),
      "--snapshot-path",
      SNAPSHOT_PATH,
      ...(options.extraArgs ?? []),
    ],
    env,
    stderr: "ignore",
  });

  const errors: Error[] = [];
  client.onerror = (error) => errors.push(error);

  try {
    await client.connect(transport);
    const result = await fn(client);
    expect(errors).toEqual([]);
    return result;
  } finally {
    await client.close();
  }
}

describe("profile resolution and CLI parsing", () => {
  test("exports exact profile constants and disjoint core/deferred partition", () => {
    expect(DEFAULT_MCP_PROFILE).toBe("core");
    expect(VALID_MCP_PROFILES).toEqual(["core", "full"]);
    expect(CORE_TOOL_NAMES).toEqual(EXPECTED_CORE_TOOLS);
    expect(ALL_TOOL_NAMES).toEqual(EXPECTED_ALL_TOOLS);
    expect(CORE_TOOL_NAMES.length).toBe(4);
    expect(DEFERRED_TOOL_NAMES.length).toBe(11);
    expect(
      new Set([...CORE_TOOL_NAMES, ...DEFERRED_TOOL_NAMES]).size,
    ).toBe(ALL_TOOL_NAMES.length);
  });

  test("defaults to core when arg and env are unset", () => {
    expect(resolveMcpProfile(undefined, {})).toBe("core");
    expect(resolveMcpProfile(null, {})).toBe("core");
    expect(resolveMcpProfile(undefined, { INTERRANK_MCP_PROFILE: undefined })).toBe(
      "core",
    );
    expect(getToolNamesForProfile(undefined, {})).toEqual(EXPECTED_CORE_TOOLS);
  });

  test("accepts exact case-sensitive core and full via arg or env", () => {
    expect(resolveMcpProfile("core", {})).toBe("core");
    expect(resolveMcpProfile("full", {})).toBe("full");
    expect(resolveMcpProfile(undefined, { INTERRANK_MCP_PROFILE: "core" })).toBe(
      "core",
    );
    expect(resolveMcpProfile(undefined, { INTERRANK_MCP_PROFILE: "full" })).toBe(
      "full",
    );
    expect(getToolNamesForProfile("full", {})).toEqual(EXPECTED_ALL_TOOLS);
  });

  test("explicit profile argument overrides valid and invalid env values", () => {
    expect(resolveMcpProfile("core", { INTERRANK_MCP_PROFILE: "full" })).toBe(
      "core",
    );
    expect(resolveMcpProfile("full", { INTERRANK_MCP_PROFILE: "core" })).toBe(
      "full",
    );
    expect(
      resolveMcpProfile("core", { INTERRANK_MCP_PROFILE: "INVALID" }),
    ).toBe("core");
    expect(resolveMcpProfile("full", { INTERRANK_MCP_PROFILE: "" })).toBe(
      "full",
    );
  });

  test.each([
    "",
    " ",
    "CORE",
    "FULL",
    "Full",
    " core",
    "core ",
    "full\n",
    "minimal",
    "all",
  ])("fails closed on invalid profile value %j (arg and env)", (invalid) => {
    expect(() => resolveMcpProfile(invalid, {})).toThrow(
      /Unknown interrank MCP profile/,
    );
    expect(() =>
      resolveMcpProfile(undefined, { INTERRANK_MCP_PROFILE: invalid }),
    ).toThrow(/Unknown interrank MCP profile/);
  });

  test("parseProfileArg handles --profile <v>, --profile=<v>, value flags, and errors", () => {
    expect(parseProfileArg([])).toBeUndefined();
    expect(parseProfileArg(["--snapshot-path", "/tmp/--profile"])).toBeUndefined();
    expect(parseProfileArg(["--profile", "core"])).toBe("core");
    expect(parseProfileArg(["--profile", "full"])).toBe("full");
    expect(parseProfileArg(["--profile=full"])).toBe("full");
    expect(parseProfileArg(["--profile=core"])).toBe("core");
    expect(
      parseProfileArg(["--profile", "core", "--profile=full"]),
    ).toBe("full");

    expect(() => parseProfileArg(["--profile"])).toThrow(
      /Missing value for --profile/,
    );
    expect(() => parseProfileArg(["--profile="])).toThrow(
      /Unknown interrank MCP profile/,
    );
    expect(() => parseProfileArg(["--profile", "CORE"])).toThrow(
      /Unknown interrank MCP profile/,
    );
    expect(() =>
      parseProfileArg(["--profile", "invalid", "--profile", "full"]),
    ).toThrow(/Unknown interrank MCP profile/);
  });

  test("lazy server construction: invalid INTERRANK_MCP_PROFILE does not break module import", async () => {
    const script = [
      "(async () => {",
      '  const mod = await import("./src/index.ts");',
      "  const built = mod.createInterrankServer({",
      '    source: { kind: "file", path: process.env.TEST_SNAPSHOT_PATH },',
      '    profile: "core",',
      "  });",
      '  console.log(JSON.stringify({ profile: built.profile, count: built.toolNames.length }));',
      "})().catch((e) => { console.error(e); process.exit(1); });",
    ].join("\n");

    const proc = spawnSync(
      "pnpm",
      ["--silent", "exec", "tsx", "-e", script],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          INTERRANK_MCP_PROFILE: "INVALID_AT_IMPORT",
          TEST_SNAPSHOT_PATH: SNAPSHOT_PATH,
        },
      },
    );
    expect(proc.status, proc.stderr).toBe(0);
    expect(JSON.parse(proc.stdout.trim())).toEqual({
      profile: "core",
      count: 4,
    });
  }, 15_000);
});

describe("direct handler availability regardless of MCP profile", () => {
  test("all 11 deferred tool handlers remain directly callable when server uses core profile", async () => {
    const source = { kind: "file" as const, path: SNAPSHOT_PATH };
    const store = new SnapshotStore(source, 300_000, SNAPSHOT_PATH);
    const { profile, toolNames, handlers } = createInterrankServer({
      source,
      store,
      profile: "core",
      env: {},
    });
    expect(profile).toBe("core");
    expect(toolNames).toEqual(EXPECTED_CORE_TOOLS);

    const directHandlers = createToolHandlers(store, source);
    expect(Object.keys(directHandlers).sort()).toEqual(
      [...EXPECTED_ALL_TOOLS].sort(),
    );

    const info = JSON.parse((await handlers.snapshot_info()).content[0].text);
    expect(info.source).toEqual({ kind: "file", path: SNAPSHOT_PATH });

    const models = JSON.parse(
      (await handlers.list_models({ limit: 2 })).content[0].text,
    );
    expect(models.returned).toBe(2);

    const firstSlug = models.items[0].slug as string;
    const single = JSON.parse(
      (await handlers.get_model({ slug: firstSlug })).content[0].text,
    );
    expect(single.slug).toBe(firstSlug);

    const benchmarks = JSON.parse(
      (await handlers.list_benchmarks({ limit: 3 })).content[0].text,
    );
    expect(benchmarks.returned).toBeGreaterThan(0);

    const recBench = JSON.parse(
      (
        await handlers.recommend_benchmarks({
          task: "code review agent",
          limit: 3,
        })
      ).content[0].text,
    );
    expect(recBench.items.length).toBeGreaterThan(0);

    const lb = JSON.parse(
      (
        await handlers.leaderboard({ metricKey: "agmobench", limit: 2 })
      ).content[0].text,
    );
    expect(lb.returned).toBe(2);

    const benchKey = benchmarks.items[0].key as string;
    const benchLb = JSON.parse(
      (
        await handlers.benchmark_leaderboard({ benchmark: benchKey, limit: 2 })
      ).content[0].text,
    );
    expect(benchLb.benchmark.key).toBe(benchKey);

    const costLb = JSON.parse(
      (
        await handlers.cost_leaderboard({ domain: "coding", limit: 2 })
      ).content[0].text,
    );
    expect(costLb.domain).toBe("coding");

    const families = JSON.parse(
      (await handlers.list_model_families()).content[0].text,
    );
    expect(families.total).toBeGreaterThan(0);

    const familyNames = (families.items as Array<{ routingName: string }>)
      .slice(0, 2)
      .map((f) => f.routingName);
    const routingCmp = JSON.parse(
      (await handlers.routing_compare({ names: familyNames })).content[0].text,
    );
    expect(routingCmp.tiers.length).toBe(2);

    const refreshed = JSON.parse(
      (await handlers.refresh_snapshot()).content[0].text,
    );
    expect(refreshed.meta).toBeDefined();
  });
});

describe("live MCP stdio surface", () => {
  test("default core profile exposes exactly 4 tools, executes all 4, and rejects hidden tools", async () => {
    await withLiveClient({}, async (client) => {
      expect(client.getInstructions()).toBe(MCP_INSTRUCTIONS_CORE);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(EXPECTED_CORE_TOOLS);

      // Verify all 4 core tools succeed live over stdio
      const rec = await client.callTool({
        name: "recommend_model",
        arguments: { task: "Review and fix bugs in a TypeScript repository" },
      });
      expect(rec.isError).not.toBe(true);
      expect(rec.structuredContent).toBeDefined();

      const resolved = await client.callTool({
        name: "resolve_routing_name",
        arguments: { name: "opus" },
      });
      expect(resolved.isError).not.toBe(true);

      const domainLb = await client.callTool({
        name: "domain_leaderboard",
        arguments: { domain: "coding", limit: 2 },
      });
      expect(domainLb.isError).not.toBe(true);
      const domainPayload = JSON.parse(
        (domainLb.content as Array<{ type: string; text: string }>)[0].text,
      );
      expect(domainPayload.returned).toBe(2);
      const slugs = (domainPayload.items as Array<{ slug: string }>).map(
        (item) => item.slug,
      );

      const compared = await client.callTool({
        name: "compare_models",
        arguments: { slugs, limit: 3 },
      });
      expect(compared.isError).not.toBe(true);

      // Calling deferred/hidden tools on core profile must fail cleanly
      for (const hidden of ["list_models", "snapshot_info", "cost_leaderboard"]) {
        const res = await client.callTool({ name: hidden, arguments: {} });
        expect(res.isError).toBe(true);
        const text = (res.content as Array<{ type: string; text: string }>)[0]
          ?.text;
        expect(text).toContain(hidden);
      }
    });
  }, 30_000);

  test("--profile full and --profile=full expose all 15 tools and deferred tools succeed", async () => {
    await withLiveClient({ extraArgs: ["--profile", "full"] }, async (client) => {
      expect(client.getInstructions()).toBe(MCP_INSTRUCTIONS_FULL);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(EXPECTED_ALL_TOOLS);

      const info = await client.callTool({
        name: "snapshot_info",
        arguments: {},
      });
      expect(info.isError).not.toBe(true);
    });

    await withLiveClient(
      { launcher: "launch-alephrank.sh", extraArgs: ["--profile=full"] },
      async (client) => {
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name)).toEqual(EXPECTED_ALL_TOOLS);
      },
    );
  }, 30_000);

  test("INTERRANK_MCP_PROFILE env var selects profile and CLI --profile overrides env (even invalid env)", async () => {
    await withLiveClient(
      { env: { INTERRANK_MCP_PROFILE: "full" } },
      async (client) => {
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name)).toEqual(EXPECTED_ALL_TOOLS);
      },
    );

    await withLiveClient(
      {
        extraArgs: ["--profile", "core"],
        env: { INTERRANK_MCP_PROFILE: "full" },
      },
      async (client) => {
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name)).toEqual(EXPECTED_CORE_TOOLS);
      },
    );

    await withLiveClient(
      {
        extraArgs: ["--profile", "core"],
        env: { INTERRANK_MCP_PROFILE: "INVALID_ENV" },
      },
      async (client) => {
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name)).toEqual(EXPECTED_CORE_TOOLS);
      },
    );
  }, 30_000);

  test("invalid INTERRANK_MCP_PROFILE or invalid CLI --profile exits non-zero fail-closed", () => {
    for (const badEnv of ["", "CORE", "Full", " core ", "minimal"]) {
      const proc = spawnSync(
        "bash",
        [
          resolve("scripts/launch-interrank.sh"),
          "--snapshot-path",
          SNAPSHOT_PATH,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            AGMODB_GITHUB_TOKEN: "offline-fixture",
            INTERRANK_MCP_PROFILE: badEnv,
          },
          timeout: 15_000,
        },
      );
      expect(proc.status).not.toBe(0);
      expect(proc.stderr).toMatch(/Unknown interrank MCP profile/);
    }

    for (const badArgs of [
      ["--profile", "CORE"],
      ["--profile=minimal"],
      ["--profile"],
    ]) {
      const proc = spawnSync(
        "bash",
        [
          resolve("scripts/launch-interrank.sh"),
          "--snapshot-path",
          SNAPSHOT_PATH,
          ...badArgs,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            AGMODB_GITHUB_TOKEN: "offline-fixture",
          },
          timeout: 15_000,
        },
      );
      expect(proc.status).not.toBe(0);
      expect(proc.stderr).toMatch(/(Unknown interrank MCP profile|Missing value for --profile)/);
    }
  }, 60_000);
});
