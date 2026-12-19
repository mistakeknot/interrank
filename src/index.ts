import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod/v4";
import {
  buildSnapshotIndexes,
  loadSnapshot,
  sortForMetric,
  type SnapshotIndexes,
  type SnapshotSource,
} from "./load.js";
import { resolveSnapshotSource } from "./source.js";
import type {
  PublicDataSnapshot,
  SnapshotModel,
  SnapshotModelFamily,
} from "./types.js";
import { scoreBenchmarks } from "./recommend.js";
import { resolveRoutingName } from "./resolve.js";
import {
  buildRecommendModelToolResult,
  decisionPacketSchema,
  normalizeRecommendModelToolInput,
  RECOMMEND_MODEL_TOOL_ANNOTATIONS,
  recommendModelToolInputSchema,
} from "./decision-packet.js";

const DEFAULT_REFRESH_MS = 5 * 60 * 1000;
const MAX_LIMIT = 200;

export const SERVER_VERSION = "0.3.6";
export const DEFAULT_MCP_PROFILE = "core" as const;
export const VALID_MCP_PROFILES = ["core", "full"] as const;
export type McpProfile = (typeof VALID_MCP_PROFILES)[number];

export const CORE_TOOL_NAMES = [
  "recommend_model",
  "resolve_routing_name",
  "compare_models",
  "domain_leaderboard",
] as const;

export const ALL_TOOL_NAMES = [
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

export type CoreToolName = (typeof CORE_TOOL_NAMES)[number];
export type ToolName = (typeof ALL_TOOL_NAMES)[number];
export type DeferredToolName = Exclude<ToolName, CoreToolName>;

export const DEFERRED_TOOL_NAMES: readonly DeferredToolName[] =
  ALL_TOOL_NAMES.filter(
    (name): name is DeferredToolName =>
      !(CORE_TOOL_NAMES as readonly string[]).includes(name),
  );

export const MCP_INSTRUCTIONS_CORE =
  "Alephrank (interrank): 4 core AgMoDB model-ranking tools — recommend_model " +
  "(canonical Decision Packet for a task + constraints), resolve_routing_name " +
  "(routing alias/variant bridge), compare_models (side-by-side benchmark matrix), " +
  "domain_leaderboard (rank models by AgMoBench domain). Pass --profile full or set " +
  "INTERRANK_MCP_PROFILE=full to expose all 15 tools (catalog/benchmark lookup, " +
  "custom/cost leaderboards, routing_compare, snapshot admin).";

export const MCP_INSTRUCTIONS_FULL =
  "Alephrank (interrank): full 15-tool AgMoDB model-ranking and routing surface. " +
  "Start with the 4 core tools: recommend_model, resolve_routing_name, " +
  "compare_models, and domain_leaderboard.";

const VALUE_TAKING_FLAGS = new Set([
  "--snapshot-path",
  "--snapshot-url",
  "--snapshot-repo",
  "--snapshot-tag",
  "--snapshot-asset",
  "--refresh-ms",
]);

const DOMAIN_ENUM_VALUES = [
  "overall",
  "reasoning",
  "coding",
  "math",
  "agentic",
  "robustness",
] as const;

export type DomainName = (typeof DOMAIN_ENUM_VALUES)[number];

const DOMAIN_METRIC_KEYS: Record<DomainName, string> = {
  overall: "agmobench",
  reasoning: "agmobench_reasoning",
  coding: "agmobench_coding",
  math: "agmobench_math",
  agentic: "agmobench_agentic",
  robustness: "agmobench_robustness",
};
const VALID_DOMAINS = Object.keys(DOMAIN_METRIC_KEYS);

type EnvMap = Record<string, string | undefined>;

export function resolveMcpProfile(
  profile?: string | null,
  env: EnvMap = process.env,
): McpProfile {
  let raw: string;
  if (profile !== undefined && profile !== null) {
    raw = profile;
  } else if (
    !Object.prototype.hasOwnProperty.call(env, "INTERRANK_MCP_PROFILE") ||
    env.INTERRANK_MCP_PROFILE === undefined
  ) {
    return DEFAULT_MCP_PROFILE;
  } else {
    raw = env.INTERRANK_MCP_PROFILE;
  }

  if (!VALID_MCP_PROFILES.includes(raw as McpProfile)) {
    throw new Error(
      `Unknown interrank MCP profile ${JSON.stringify(raw)}; expected exact match in: ${VALID_MCP_PROFILES.join(", ")}`,
    );
  }
  return raw as McpProfile;
}

export function parseProfileArg(argv: string[]): McpProfile | undefined {
  let parsed: McpProfile | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (VALUE_TAKING_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg === "--profile") {
      if (i + 1 >= argv.length) {
        throw new Error(
          `Missing value for --profile; expected exact match in: ${VALID_MCP_PROFILES.join(", ")}`,
        );
      }
      parsed = resolveMcpProfile(argv[i + 1], {});
      i += 1;
      continue;
    }
    if (arg.startsWith("--profile=")) {
      const value = arg.slice("--profile=".length);
      parsed = resolveMcpProfile(value, {});
    }
  }
  return parsed;
}

export function getToolNamesForProfile(
  profile?: string | null,
  env: EnvMap = process.env,
): readonly ToolName[] {
  const resolved = resolveMcpProfile(profile, env);
  return resolved === "core" ? CORE_TOOL_NAMES : ALL_TOOL_NAMES;
}

export type SnapshotState = {
  snapshot: PublicDataSnapshot;
  indexes: SnapshotIndexes;
  loadedAt: number;
};

export class SnapshotStore {
  private state: SnapshotState | null = null;
  private inflight: Promise<SnapshotState> | null = null;

  constructor(
    private readonly source: SnapshotSource,
    private readonly refreshMs: number,
    private readonly label: string,
  ) {}

  async get(): Promise<SnapshotState> {
    if (this.state && Date.now() - this.state.loadedAt <= this.refreshMs) {
      return this.state;
    }
    // Coalesce concurrent callers onto a single in-flight load so we don't
    // double-fetch the snapshot when a background prefetch races a tool call.
    if (!this.inflight) {
      this.inflight = this.loadFresh().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  async refresh(): Promise<SnapshotState> {
    this.inflight = this.loadFresh().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async loadFresh(): Promise<SnapshotState> {
    const wasFirstLoad = this.state === null;
    const snapshot = await loadSnapshot(this.source);
    const indexes = buildSnapshotIndexes(snapshot);
    const next: SnapshotState = { snapshot, indexes, loadedAt: Date.now() };
    this.state = next;
    if (wasFirstLoad) {
      const familyCount = snapshot.modelFamilies?.length ?? 0;
      console.error(
        `interrank snapshot loaded: ${snapshot.models.length} models, ${familyCount} families from ${this.label}`,
      );
    }
    return next;
  }
}

function parseArgValue(argv: string[], flag: string): string | null {
  const idx = argv.indexOf(flag);
  if (idx === -1) return null;
  return argv[idx + 1] ?? null;
}

export function resolveRefreshMs(
  argv: string[],
  env: EnvMap = process.env,
): number {
  const arg =
    parseArgValue(argv, "--refresh-ms") ?? env.AGMODB_SNAPSHOT_REFRESH_MS;
  if (!arg) return DEFAULT_REFRESH_MS;
  const value = Number(arg);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid refresh interval: ${arg}`);
  }
  return value;
}

function coerceLimit(limit: number | undefined): number {
  if (!limit) return 20;
  return Math.max(1, Math.min(limit, MAX_LIMIT));
}

function sourceInfo(source: SnapshotSource): Record<string, string> {
  if (source.kind === "file") {
    return { kind: "file", path: source.path };
  }
  if (source.kind === "url") {
    return { kind: "url", url: source.url };
  }
  return {
    kind: "githubRelease",
    repository: `${source.owner}/${source.repo}`,
    tag: source.tag,
    assetName: source.assetName,
    auth: source.token ? "token" : "none",
  };
}

export function sourceLabel(source: SnapshotSource): string {
  if (source.kind === "file") return source.path;
  if (source.kind === "url") return source.url;
  return `${source.owner}/${source.repo}@${source.tag}:${source.assetName}`;
}

function jsonContent(value: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(value, null, 2),
      },
    ],
  };
}

function getMetricValue(
  model: SnapshotModel,
  metricKey: string,
): number | null {
  const value = model.metricValues[metricKey];
  return typeof value === "number" && !Number.isNaN(value) ? value : null;
}

function filterByProvider(
  models: SnapshotModel[],
  provider?: string,
): SnapshotModel[] {
  if (!provider) return models;
  const p = provider.trim().toLowerCase();
  return models.filter(
    (model) =>
      model.providerSlug.toLowerCase() === p ||
      model.providerName.toLowerCase() === p,
  );
}

function modelCard(model: SnapshotModel, metricKey?: string) {
  return {
    slug: model.slug,
    name: model.name,
    provider: model.providerName,
    providerSlug: model.providerSlug,
    releaseDate: model.releaseDate,
    capabilitySummary: model.capabilitySummary,
    metricValue: metricKey ? getMetricValue(model, metricKey) : null,
  };
}

/**
 * Create directly callable handlers for all 15 interrank tools.
 * Deferred tools remain directly importable and callable here even when the
 * MCP server runs in the default 4-tool 'core' profile.
 */
export function createToolHandlers(store: SnapshotStore, source: SnapshotSource) {
  const snapshot_info = async () => {
    const state = await store.get();
    return jsonContent({
      source: sourceInfo(source),
      loadedAt: new Date(state.loadedAt).toISOString(),
      meta: state.snapshot.meta,
    });
  };

  const refresh_snapshot = async () => {
    const state = await store.refresh();
    return jsonContent({
      source: sourceInfo(source),
      loadedAt: new Date(state.loadedAt).toISOString(),
      meta: state.snapshot.meta,
    });
  };

  const list_models = async ({
    query,
    provider,
    metricKey,
    sortDirection,
    limit,
  }: {
    query?: string;
    provider?: string;
    metricKey?: string;
    sortDirection?: "asc" | "desc";
    limit?: number;
  } = {}) => {
    const state = await store.get();

    let models = state.snapshot.models;

    if (query) {
      const q = query.trim().toLowerCase();
      models = models.filter(
        (model) =>
          model.name.toLowerCase().includes(q) ||
          model.slug.toLowerCase().includes(q) ||
          model.providerName.toLowerCase().includes(q) ||
          model.providerSlug.toLowerCase().includes(q),
      );
    }

    models = filterByProvider(models, provider);

    const sortKey = metricKey ?? "agmobench";
    const metric = state.indexes.metricsByKey.get(sortKey);
    if (!metric) {
      throw new Error(`Unknown metric key: ${sortKey}`);
    }

    const sorted = sortForMetric(
      models,
      sortKey,
      metric.higherIsBetter,
      sortDirection,
    );
    const capped = sorted.slice(0, coerceLimit(limit));

    return jsonContent({
      total: models.length,
      returned: capped.length,
      sortMetric: {
        key: metric.key,
        label: metric.label,
        higherIsBetter: metric.higherIsBetter,
      },
      items: capped.map((model) => modelCard(model, metric.key)),
    });
  };

  const get_model = async ({ slug }: { slug: string }) => {
    const state = await store.get();
    const model = state.indexes.modelsBySlug.get(slug);
    if (!model) {
      throw new Error(`Model not found: ${slug}`);
    }
    return jsonContent(model);
  };

  const list_benchmarks = async ({
    query,
    category,
    source: benchmarkSource,
    limit,
  }: {
    query?: string;
    category?: string;
    source?: string;
    limit?: number;
  } = {}) => {
    const state = await store.get();
    let items = state.snapshot.benchmarks;

    if (query) {
      const q = query.trim().toLowerCase();
      items = items.filter((benchmark) => {
        return (
          benchmark.key.toLowerCase().includes(q) ||
          benchmark.slug.toLowerCase().includes(q) ||
          benchmark.name.toLowerCase().includes(q) ||
          benchmark.description?.toLowerCase().includes(q) ||
          (benchmark.relevantUseCases ?? []).some((uc) =>
            uc.toLowerCase().includes(q),
          )
        );
      });
    }

    if (category) {
      const c = category.trim().toLowerCase();
      items = items.filter(
        (benchmark) => benchmark.category.toLowerCase() === c,
      );
    }

    if (benchmarkSource) {
      const s = benchmarkSource.trim().toLowerCase();
      items = items.filter(
        (benchmark) => benchmark.source.toLowerCase() === s,
      );
    }

    const capped = items.slice(0, coerceLimit(limit));
    return jsonContent({
      total: items.length,
      returned: capped.length,
      items: capped.map((benchmark) => ({
        key: benchmark.key,
        slug: benchmark.slug,
        name: benchmark.name,
        source: benchmark.source,
        category: benchmark.category,
        higherIsBetter: benchmark.higherIsBetter,
        description: benchmark.description,
        strengths: benchmark.strengths,
        caveats: benchmark.caveats,
        relevantUseCases: benchmark.relevantUseCases,
        scoreInterpretation: benchmark.scoreInterpretation ?? "unknown",
        contaminationRisk: benchmark.contaminationRisk ?? "unknown",
        freshnessType: benchmark.freshnessType ?? "unknown",
        metadataStatus: benchmark.metadataStatus ?? "unknown",
        maxScore: benchmark.maxScore,
      })),
    });
  };

  const recommend_benchmarks = async ({
    task,
    categories,
    limit,
  }: {
    task: string;
    categories?: string[];
    limit?: number;
  }) => {
    const state = await store.get();
    let benchmarks = state.snapshot.benchmarks;

    if (categories && categories.length > 0) {
      const cats = new Set(categories.map((c) => c.trim().toLowerCase()));
      benchmarks = benchmarks.filter((b) =>
        cats.has(b.category.toLowerCase()),
      );
    }

    const results = scoreBenchmarks(task, benchmarks, coerceLimit(limit));

    return jsonContent({
      task,
      total: results.length,
      items: results.map((r) => ({
        key: r.key,
        slug: r.slug,
        name: r.name,
        category: r.category,
        description: r.description,
        caveats: r.caveats,
        relevantUseCases: r.relevantUseCases,
        scoreInterpretation: r.scoreInterpretation ?? "unknown",
        contaminationRisk: r.contaminationRisk ?? "unknown",
        freshnessType: r.freshnessType ?? "unknown",
        metadataStatus: r.metadataStatus ?? "unknown",
        score: r.score,
        matchReason: r.matchReason,
      })),
    });
  };

  const recommend_model = async (
    input: z.output<typeof recommendModelToolInputSchema>,
  ) => {
    const state = await store.get();
    return buildRecommendModelToolResult(
      normalizeRecommendModelToolInput(input),
      state.snapshot,
    );
  };

  const leaderboard = async ({
    metricKey,
    provider,
    sortDirection,
    includePredicted,
    limit,
  }: {
    metricKey: string;
    provider?: string;
    sortDirection?: "asc" | "desc";
    includePredicted?: boolean;
    limit?: number;
  }) => {
    const state = await store.get();
    const metric = state.indexes.metricsByKey.get(metricKey);
    if (!metric) {
      throw new Error(`Unknown metric key: ${metricKey}`);
    }

    const models = filterByProvider(state.snapshot.models, provider);

    let ranked = sortForMetric(
      models,
      metric.key,
      metric.higherIsBetter,
      sortDirection,
    ).filter((model) => getMetricValue(model, metric.key) != null);

    if (includePredicted === false) {
      ranked = ranked.filter(
        (model) => !model.predictedMetricKeys.includes(metric.key),
      );
    }

    const capped = ranked.slice(0, coerceLimit(limit));

    return jsonContent({
      metric: {
        key: metric.key,
        label: metric.label,
        higherIsBetter: metric.higherIsBetter,
      },
      total: ranked.length,
      returned: capped.length,
      items: capped.map((model, index) => ({
        rank: index + 1,
        slug: model.slug,
        name: model.name,
        provider: model.providerName,
        value: model.metricValues[metric.key],
        predicted: model.predictedMetricKeys.includes(metric.key),
      })),
    });
  };

  const benchmark_leaderboard = async ({
    benchmark,
    provider,
    sortDirection,
    includePredicted,
    limit,
  }: {
    benchmark: string;
    provider?: string;
    sortDirection?: "asc" | "desc";
    includePredicted?: boolean;
    limit?: number;
  }) => {
    const state = await store.get();
    const resolved =
      state.indexes.benchmarksByKey.get(benchmark) ??
      state.indexes.benchmarksBySlug.get(benchmark);

    if (!resolved) {
      throw new Error(`Unknown benchmark key/slug: ${benchmark}`);
    }

    const models = filterByProvider(state.snapshot.models, provider);

    let ranked = sortForMetric(
      models,
      resolved.key,
      resolved.higherIsBetter,
      sortDirection,
    ).filter((model) => getMetricValue(model, resolved.key) != null);

    if (includePredicted === false) {
      ranked = ranked.filter(
        (model) => !model.predictedMetricKeys.includes(resolved.key),
      );
    }

    const capped = ranked.slice(0, coerceLimit(limit));

    return jsonContent({
      benchmark: resolved,
      total: ranked.length,
      returned: capped.length,
      items: capped.map((model, index) => ({
        rank: index + 1,
        slug: model.slug,
        name: model.name,
        provider: model.providerName,
        value: model.metricValues[resolved.key],
        predicted: model.predictedMetricKeys.includes(resolved.key),
      })),
    });
  };

  const compare_models = async ({
    slugs,
    benchmarkKeys,
    category,
    limit,
  }: {
    slugs: string[];
    benchmarkKeys?: string[];
    category?: string;
    limit?: number;
  }) => {
    const state = await store.get();

    const models: SnapshotModel[] = [];
    const notFound: string[] = [];
    for (const slug of slugs) {
      const model = state.indexes.modelsBySlug.get(slug);
      if (!model) {
        notFound.push(slug);
      } else {
        models.push(model);
      }
    }
    if (notFound.length > 0) {
      throw new Error(`Models not found: ${notFound.join(", ")}`);
    }

    let benchmarks = state.snapshot.benchmarks;
    if (benchmarkKeys && benchmarkKeys.length > 0) {
      const keySet = new Set(benchmarkKeys);
      benchmarks = benchmarks.filter((b) => keySet.has(b.key));
    }
    if (category) {
      const c = category.trim().toLowerCase();
      benchmarks = benchmarks.filter((b) => b.category.toLowerCase() === c);
    }

    benchmarks = benchmarks.filter((b) =>
      models.some((m) => {
        const v = m.metricValues[b.key];
        return typeof v === "number" && !Number.isNaN(v);
      }),
    );

    const cappedBenchmarks = benchmarks.slice(0, coerceLimit(limit));

    const modelHeaders = models.map((m) => ({
      slug: m.slug,
      name: m.name,
      provider: m.providerName,
    }));

    const benchmarkHeaders = cappedBenchmarks.map((b) => ({
      key: b.key,
      name: b.name,
      category: b.category,
      higherIsBetter: b.higherIsBetter,
    }));

    const cells = models.map((model) =>
      cappedBenchmarks.map((benchmark) => ({
        value: getMetricValue(model, benchmark.key),
        predicted: model.predictedMetricKeys.includes(benchmark.key),
      })),
    );

    const compositeKeys = [
      "agmobench",
      "agmobench_reasoning",
      "agmobench_coding",
      "agmobench_math",
      "agmobench_agentic",
      "agmobench_robustness",
    ];
    const composites = compositeKeys.map((key) => ({
      key,
      values: models.map((model) => getMetricValue(model, key)),
    }));

    return jsonContent({
      models: modelHeaders,
      benchmarks: benchmarkHeaders,
      cells,
      composites,
    });
  };

  const domain_leaderboard = async ({
    domain,
    provider,
    includePredicted,
    limit,
  }: {
    domain: DomainName;
    provider?: string;
    includePredicted?: boolean;
    limit?: number;
  }) => {
    const state = await store.get();
    const metricKey = DOMAIN_METRIC_KEYS[domain];
    const metric = state.indexes.metricsByKey.get(metricKey);
    if (!metric) {
      throw new Error(
        `Domain metric not found: ${metricKey}. Valid domains: ${VALID_DOMAINS.join(", ")}`,
      );
    }

    const models = filterByProvider(state.snapshot.models, provider);

    let ranked = sortForMetric(
      models,
      metric.key,
      metric.higherIsBetter,
    ).filter((model) => getMetricValue(model, metric.key) != null);

    if (includePredicted === false) {
      ranked = ranked.filter(
        (model) => !model.predictedMetricKeys.includes(metric.key),
      );
    }

    const capped = ranked.slice(0, coerceLimit(limit));

    return jsonContent({
      domain,
      metric: {
        key: metric.key,
        label: metric.label,
        higherIsBetter: metric.higherIsBetter,
      },
      total: ranked.length,
      returned: capped.length,
      items: capped.map((model, index) => ({
        rank: index + 1,
        slug: model.slug,
        name: model.name,
        provider: model.providerName,
        value: model.metricValues[metric.key],
        predicted: model.predictedMetricKeys.includes(metric.key),
      })),
    });
  };

  const cost_leaderboard = async ({
    metricKey,
    domain,
    costMetric,
    provider,
    includePredicted,
    limit,
  }: {
    metricKey?: string;
    domain?: DomainName;
    costMetric?: string;
    provider?: string;
    includePredicted?: boolean;
    limit?: number;
  }) => {
    if (!metricKey && !domain) {
      throw new Error("Exactly one of metricKey or domain is required.");
    }
    if (metricKey && domain) {
      throw new Error("metricKey and domain are mutually exclusive.");
    }

    const state = await store.get();

    const resolvedMetricKey = domain ? DOMAIN_METRIC_KEYS[domain] : metricKey!;
    const metric = state.indexes.metricsByKey.get(resolvedMetricKey);
    if (!metric) {
      throw new Error(`Unknown metric key: ${resolvedMetricKey}`);
    }

    const costKey = costMetric ?? "blendedPricePerM";
    const costMeta = state.indexes.metricsByKey.get(costKey);
    if (!costMeta) {
      throw new Error(`Unknown cost metric key: ${costKey}`);
    }

    let models = filterByProvider(state.snapshot.models, provider);

    if (includePredicted === false) {
      models = models.filter(
        (model) => !model.predictedMetricKeys.includes(resolvedMetricKey),
      );
    }

    let excludedCount = 0;
    const withData = models.filter((model) => {
      const benchmarkValue = getMetricValue(model, resolvedMetricKey);
      const costValue = getMetricValue(model, costKey);
      if (benchmarkValue == null || costValue == null || costValue === 0) {
        excludedCount++;
        return false;
      }
      return true;
    });

    const ranked = withData.map((model) => {
      const benchmarkScore = getMetricValue(model, resolvedMetricKey)!;
      const costValue = getMetricValue(model, costKey)!;
      const efficiencyRatio =
        Math.round((benchmarkScore / costValue) * 100) / 100;

      return {
        slug: model.slug,
        name: model.name,
        provider: model.providerName,
        benchmarkScore: Math.round(benchmarkScore * 100) / 100,
        costValue: Math.round(costValue * 100) / 100,
        efficiencyRatio,
        predicted: model.predictedMetricKeys.includes(resolvedMetricKey),
      };
    });

    ranked.sort((a, b) => b.efficiencyRatio - a.efficiencyRatio);
    const capped = ranked.slice(0, coerceLimit(limit));

    return jsonContent({
      metric: {
        key: metric.key,
        label: metric.label,
        higherIsBetter: metric.higherIsBetter,
      },
      costMetric: { key: costMeta.key, label: costMeta.label },
      domain: domain ?? null,
      total: ranked.length,
      returned: capped.length,
      excludedCount,
      items: capped.map((item, index) => ({
        rank: index + 1,
        ...item,
      })),
    });
  };

  const resolve_routing_name = async ({
    name,
    domains,
  }: {
    name: string;
    domains?: DomainName[];
  }) => {
    const state = await store.get();
    // Variant-aware resolution: handles "opus reasoning", "gpt-5 high",
    // Anthropic's unmarked-reasoning naming, etc. (agmodb-dhu.2)
    const resolution = resolveRoutingName(name, state.indexes);

    if (!resolution) {
      const available = Array.isArray(state.snapshot.modelFamilies)
        ? state.snapshot.modelFamilies.map((f) => f.routingName)
        : [];
      throw new Error(
        `Unknown routing name: "${name}". ${available.length > 0 ? `Available families: ${available.join(", ")}` : "No model families in snapshot (requires v2+ snapshot)."}`,
      );
    }

    const family = resolution.family;

    if (resolution.selection.kind === "blocked-alias") {
      throw new Error(
        `Routing name "${name}" is cataloged but is not a runnable model route. Use "${family.routingName}" with one of its supported effort settings instead.`,
      );
    }
    if (resolution.selection.kind === "unsupported-effort") {
      throw new Error(
        `Unsupported effort for "${family.routingName}": "${resolution.effort}". Supported efforts: ${(family.supportedEfforts ?? []).join(", ")}.`,
      );
    }

    // Use only the resolver's selected route. Ambiguous v3 queries must not
    // silently fall back to a primary or first member.
    let primaryModel = resolution.selection.route
      ? state.indexes.modelsBySlug.get(resolution.selection.route.modelSlug)
      : undefined;
    const allowLegacyModelFallback =
      resolution.catalog.snapshotVersion < 3 &&
      !resolution.selection.requiresExactSlug;
    if (!primaryModel && allowLegacyModelFallback) {
      primaryModel = resolution.resolvedSlug
        ? state.indexes.modelsBySlug.get(resolution.resolvedSlug)
        : undefined;
    }
    if (!primaryModel && allowLegacyModelFallback) {
      primaryModel = state.indexes.modelsBySlug.get(family.primarySlug);
    }
    if (!primaryModel && allowLegacyModelFallback) {
      for (const slug of family.slugs) {
        primaryModel = state.indexes.modelsBySlug.get(slug);
        if (primaryModel) break;
      }
    }

    const domainKeys: readonly DomainName[] = domains ?? DOMAIN_ENUM_VALUES;
    const domainScores: Record<string, number | null> = {};
    if (primaryModel) {
      for (const domain of domainKeys) {
        const metricKey = DOMAIN_METRIC_KEYS[domain];
        if (metricKey) {
          domainScores[domain] = getMetricValue(primaryModel, metricKey);
        }
      }
    }

    const keyMetrics: Record<string, number | null> = {};
    if (primaryModel) {
      for (const key of [
        "blendedPricePerM",
        "inputPricePerM",
        "outputPricePerM",
        "outputTokensPerSec",
        "ttftSeconds",
        "contextWindow",
        "intelligenceIndex",
        "codingIndex",
      ]) {
        keyMetrics[key] = getMetricValue(primaryModel, key);
      }
    }

    return jsonContent({
      catalog: resolution.catalog,
      family: {
        routingName: family.routingName,
        displayName: family.displayName,
        provider: family.provider,
        primarySlug: family.primarySlug,
        costTier: family.costTier,
        strengths: family.strengths,
        memberSlugs: family.slugs,
        aliases: family.aliases,
        aliasTargets: family.aliasTargets ?? {},
        routeContract: family.runnableModel
          ? {
              model: family.runnableModel,
              supportedEfforts: family.supportedEfforts ?? [],
              serviceTiers: family.serviceTiers ?? [],
              minimumCodexVersion: family.minimumCodexVersion ?? null,
              contextWindow: family.contextWindow ?? null,
              maxOutputTokens: family.maxOutputTokens ?? null,
              capabilities: family.capabilities ?? null,
              tools: family.tools ?? [],
              pricing: family.pricing ?? null,
            }
          : null,
        members: resolution.members.map((member) => ({
          slug: member.slug,
          present: member.model !== null,
          route: member.route,
          model: member.model
            ? {
                slug: member.model.slug,
                name: member.model.name,
                provider: member.model.providerName,
                providerSlug: member.model.providerSlug,
                releaseDate: member.model.releaseDate,
                capabilitySummary: member.model.capabilitySummary,
              }
            : null,
        })),
      },
      selection: resolution.selection,
      primaryModel: primaryModel
        ? {
            slug: primaryModel.slug,
            name: primaryModel.name,
            provider: primaryModel.providerName,
            releaseDate: primaryModel.releaseDate,
            capabilitySummary: primaryModel.capabilitySummary,
          }
        : null,
      variant: {
        resolvedSlug: resolution.resolvedSlug,
        posture: resolution.variant,
        provenance: resolution.variantProvenance,
        requested: resolution.requestedVariant,
        fellBackToPrimary: resolution.fellBackToPrimary,
        effort: resolution.effort,
      },
      domainScores,
      keyMetrics,
      resolved: primaryModel != null && resolution.selection.route !== null,
    });
  };

  const routing_compare = async ({
    names,
    domains,
  }: {
    names: string[];
    domains?: DomainName[];
  }) => {
    const state = await store.get();
    const domainKeys: readonly DomainName[] = domains ?? DOMAIN_ENUM_VALUES;

    const entries: Array<{
      routingName: string;
      family: SnapshotModelFamily | null;
      model: SnapshotModel | null;
      domainScores: Record<string, number | null>;
      cost: {
        blended: number | null;
        input: number | null;
        output: number | null;
      };
      speed: { tokensPerSec: number | null; ttft: number | null };
    }> = [];

    for (const name of names) {
      const family =
        state.indexes.familyByName.get(name.trim().toLowerCase()) ?? null;

      let model: SnapshotModel | null = null;
      if (family) {
        model = state.indexes.modelsBySlug.get(family.primarySlug) ?? null;
        if (!model) {
          for (const slug of family.slugs) {
            model = state.indexes.modelsBySlug.get(slug) ?? null;
            if (model) break;
          }
        }
      }

      const domainScores: Record<string, number | null> = {};
      for (const domain of domainKeys) {
        const metricKey = DOMAIN_METRIC_KEYS[domain];
        domainScores[domain] =
          model && metricKey ? getMetricValue(model, metricKey) : null;
      }

      entries.push({
        routingName: name,
        family,
        model,
        domainScores,
        cost: {
          blended: model ? getMetricValue(model, "blendedPricePerM") : null,
          input: model ? getMetricValue(model, "inputPricePerM") : null,
          output: model ? getMetricValue(model, "outputPricePerM") : null,
        },
        speed: {
          tokensPerSec: model
            ? getMetricValue(model, "outputTokensPerSec")
            : null,
          ttft: model ? getMetricValue(model, "ttftSeconds") : null,
        },
      });
    }

    const domainWinners: Record<string, string | null> = {};
    for (const domain of domainKeys) {
      let bestName: string | null = null;
      let bestScore = -Infinity;
      for (const entry of entries) {
        const score = entry.domainScores[domain];
        if (score != null && score > bestScore) {
          bestScore = score;
          bestName = entry.routingName;
        }
      }
      domainWinners[domain] = bestName;
    }

    let cheapest: string | null = null;
    let cheapestPrice = Infinity;
    for (const entry of entries) {
      if (entry.cost.blended != null && entry.cost.blended < cheapestPrice) {
        cheapestPrice = entry.cost.blended;
        cheapest = entry.routingName;
      }
    }

    let fastest: string | null = null;
    let fastestSpeed = -Infinity;
    for (const entry of entries) {
      if (
        entry.speed.tokensPerSec != null &&
        entry.speed.tokensPerSec > fastestSpeed
      ) {
        fastestSpeed = entry.speed.tokensPerSec;
        fastest = entry.routingName;
      }
    }

    return jsonContent({
      tiers: entries.map((e) => ({
        routingName: e.routingName,
        displayName: e.family?.displayName ?? e.routingName,
        provider: e.family?.provider ?? null,
        costTier: e.family?.costTier ?? null,
        strengths: e.family?.strengths ?? [],
        resolved: e.model != null,
        modelSlug: e.model?.slug ?? null,
        domainScores: e.domainScores,
        cost: e.cost,
        speed: e.speed,
      })),
      domainWinners,
      cheapest,
      fastest,
    });
  };

  const list_model_families = async ({
    costTier,
    provider,
  }: {
    costTier?: "budget" | "mid" | "premium";
    provider?: string;
  } = {}) => {
    const state = await store.get();
    let families = state.snapshot.modelFamilies ?? [];

    if (costTier) {
      families = families.filter((f) => f.costTier === costTier);
    }
    if (provider) {
      const p = provider.trim().toLowerCase();
      families = families.filter((f) => f.provider.toLowerCase() === p);
    }

    return jsonContent({
      total: families.length,
      snapshotVersion: state.snapshot.meta.version,
      items: families.map((f) => {
        const primaryModel = state.indexes.modelsBySlug.get(f.primarySlug);
        return {
          routingName: f.routingName,
          displayName: f.displayName,
          provider: f.provider,
          primarySlug: f.primarySlug,
          costTier: f.costTier,
          strengths: f.strengths,
          aliases: f.aliases,
          resolved: primaryModel != null,
          agmobench: primaryModel
            ? getMetricValue(primaryModel, "agmobench")
            : null,
          price: primaryModel
            ? getMetricValue(primaryModel, "blendedPricePerM")
            : null,
        };
      }),
    });
  };

  return {
    snapshot_info,
    refresh_snapshot,
    list_models,
    get_model,
    list_benchmarks,
    recommend_benchmarks,
    recommend_model,
    leaderboard,
    benchmark_leaderboard,
    compare_models,
    domain_leaderboard,
    cost_leaderboard,
    resolve_routing_name,
    routing_compare,
    list_model_families,
  };
}

export type InterrankToolHandlers = ReturnType<typeof createToolHandlers>;

export type CreateInterrankServerOptions = {
  source: SnapshotSource;
  refreshMs?: number;
  profile?: string | null;
  env?: EnvMap;
  store?: SnapshotStore;
};

/**
 * Lazily construct an interrank MCP server for the validated profile ('core' or 'full').
 * Never called at module import time so an invalid INTERRANK_MCP_PROFILE env var
 * does not break imports or explicit CLI `--profile` overrides.
 */
export function createInterrankServer(options: CreateInterrankServerOptions): {
  server: McpServer;
  store: SnapshotStore;
  profile: McpProfile;
  handlers: InterrankToolHandlers;
  toolNames: readonly ToolName[];
} {
  const profile = resolveMcpProfile(options.profile, options.env);
  const refreshMs = options.refreshMs ?? DEFAULT_REFRESH_MS;
  const store =
    options.store ??
    new SnapshotStore(options.source, refreshMs, sourceLabel(options.source));
  const handlers = createToolHandlers(store, options.source);
  const toolNames = getToolNamesForProfile(profile, options.env);
  const instructions =
    profile === "core" ? MCP_INSTRUCTIONS_CORE : MCP_INSTRUCTIONS_FULL;

  const server = new McpServer(
    {
      name: "interrank",
      title: "Alephrank",
      version: SERVER_VERSION,
    },
    { instructions },
  );

  const registerByName: Record<ToolName, () => void> = {
    snapshot_info: () => {
      server.registerTool(
        "snapshot_info",
        {
          description:
            "Return snapshot metadata and currently configured source (local file, URL, or GitHub release asset).",
        },
        handlers.snapshot_info,
      );
    },
    refresh_snapshot: () => {
      server.registerTool(
        "refresh_snapshot",
        {
          description: "Force-reload the snapshot from source now.",
        },
        handlers.refresh_snapshot,
      );
    },
    list_models: () => {
      server.registerTool(
        "list_models",
        {
          description:
            "List models with optional text/provider filtering and metric sorting.",
          inputSchema: {
            query: z
              .string()
              .optional()
              .describe("Case-insensitive search on name/slug/provider."),
            provider: z
              .string()
              .optional()
              .describe("Provider slug or provider name."),
            metricKey: z
              .string()
              .optional()
              .describe("Metric key to sort by (default: agmobench)."),
            sortDirection: z.enum(["asc", "desc"]).optional(),
            limit: z.number().int().min(1).max(MAX_LIMIT).optional(),
          },
        },
        handlers.list_models,
      );
    },
    get_model: () => {
      server.registerTool(
        "get_model",
        {
          description:
            "Get a model by slug, including all metric values and prediction flags.",
          inputSchema: {
            slug: z.string().min(1),
          },
        },
        handlers.get_model,
      );
    },
    list_benchmarks: () => {
      server.registerTool(
        "list_benchmarks",
        {
          description: "List benchmark definitions and description metadata.",
          inputSchema: {
            query: z.string().optional(),
            category: z.string().optional(),
            source: z.string().optional(),
            limit: z.number().int().min(1).max(MAX_LIMIT).optional(),
          },
        },
        handlers.list_benchmarks,
      );
    },
    recommend_benchmarks: () => {
      server.registerTool(
        "recommend_benchmarks",
        {
          description:
            "Given a natural-language task description, return the most relevant benchmarks for evaluating models on that task. Uses keyword matching against benchmark metadata plus domain affinity boosting.",
          inputSchema: {
            task: z
              .string()
              .min(1)
              .describe(
                "Natural-language task description, e.g. 'customer support chatbot' or 'code review agent'.",
              ),
            categories: z
              .array(z.string())
              .optional()
              .describe("Optional category filter (e.g. ['coding', 'agents'])."),
            limit: z
              .number()
              .int()
              .min(1)
              .max(MAX_LIMIT)
              .optional()
              .describe("Max benchmarks to return (default: 10)."),
          },
        },
        handlers.recommend_benchmarks,
      );
    },
    recommend_model: () => {
      server.registerTool(
        "recommend_model",
        {
          title: "Recommend model with Decision Packet",
          description:
            "Build the canonical AgMoDB Decision Packet for a task and hard constraints (route identity, cost, latency, provenance, uncertainty, freshness, alternatives, next eval).",
          inputSchema: recommendModelToolInputSchema,
          outputSchema: decisionPacketSchema,
          annotations: RECOMMEND_MODEL_TOOL_ANNOTATIONS,
        },
        handlers.recommend_model,
      );
    },
    leaderboard: () => {
      server.registerTool(
        "leaderboard",
        {
          description:
            "Rank models by a metric key from the snapshot (read-only, no Neon queries).",
          inputSchema: {
            metricKey: z.string().min(1),
            provider: z.string().optional(),
            sortDirection: z.enum(["asc", "desc"]).optional(),
            includePredicted: z
              .boolean()
              .optional()
              .describe("Include BenchPress-predicted cells (default: true)."),
            limit: z.number().int().min(1).max(MAX_LIMIT).optional(),
          },
        },
        handlers.leaderboard,
      );
    },
    benchmark_leaderboard: () => {
      server.registerTool(
        "benchmark_leaderboard",
        {
          description:
            "Rank models for a benchmark by key or slug. Resolves higher/lower-is-better automatically from benchmark definitions.",
          inputSchema: {
            benchmark: z.string().min(1).describe("Benchmark key or slug."),
            provider: z.string().optional(),
            sortDirection: z.enum(["asc", "desc"]).optional(),
            includePredicted: z
              .boolean()
              .optional()
              .describe("Include BenchPress-predicted cells (default: true)."),
            limit: z.number().int().min(1).max(MAX_LIMIT).optional(),
          },
        },
        handlers.benchmark_leaderboard,
      );
    },
    compare_models: () => {
      server.registerTool(
        "compare_models",
        {
          description:
            "Compare 2-10 models side-by-side across benchmarks and AgMoBench composites with prediction flags.",
          inputSchema: {
            slugs: z
              .array(z.string().min(1))
              .min(2)
              .max(10)
              .describe("Model slugs to compare."),
            benchmarkKeys: z
              .array(z.string())
              .optional()
              .describe("Specific benchmark keys (default: all with data)."),
            category: z
              .string()
              .optional()
              .describe("Benchmark category filter (e.g. 'coding')."),
            limit: z
              .number()
              .int()
              .min(1)
              .max(MAX_LIMIT)
              .optional()
              .describe("Max benchmarks in matrix."),
          },
        },
        handlers.compare_models,
      );
    },
    domain_leaderboard: () => {
      server.registerTool(
        "domain_leaderboard",
        {
          description:
            "Rank models by AgMoBench domain (overall, reasoning, coding, math, agentic, robustness) with optional provider filter.",
          inputSchema: {
            domain: z
              .enum(DOMAIN_ENUM_VALUES)
              .describe("AgMoBench domain to rank by."),
            provider: z
              .string()
              .optional()
              .describe("Provider slug or name filter."),
            includePredicted: z
              .boolean()
              .optional()
              .describe("Include BenchPress-predicted cells (default: true)."),
            limit: z.number().int().min(1).max(MAX_LIMIT).optional(),
          },
        },
        handlers.domain_leaderboard,
      );
    },
    cost_leaderboard: () => {
      server.registerTool(
        "cost_leaderboard",
        {
          description:
            "Rank models by cost-efficiency: benchmark performance per dollar. Higher efficiency = better value. Provide exactly one of metricKey or domain (not both, not neither).",
          inputSchema: {
            metricKey: z
              .string()
              .optional()
              .describe(
                "Metric key to rank efficiency for. Required if domain is not provided. Mutually exclusive with domain.",
              ),
            domain: z
              .enum(DOMAIN_ENUM_VALUES)
              .optional()
              .describe(
                "AgMoBench domain. Required if metricKey is not provided. Mutually exclusive with metricKey.",
              ),
            costMetric: z
              .string()
              .optional()
              .describe("Cost metric key (default: blendedPricePerM)."),
            provider: z
              .string()
              .optional()
              .describe("Filter by provider slug or name."),
            includePredicted: z
              .boolean()
              .optional()
              .describe("Include BenchPress-predicted cells (default: true)."),
            limit: z.number().int().min(1).max(MAX_LIMIT).optional(),
          },
        },
        handlers.cost_leaderboard,
      );
    },
    resolve_routing_name: () => {
      server.registerTool(
        "resolve_routing_name",
        {
          description:
            "Resolve a routing alias, variant, or slug (e.g. 'opus', 'sonnet', 'gpt-5 high') to its authoritative AgMoDB family, route contract, domain scores, and pricing/speed metrics.",
          inputSchema: {
            name: z
              .string()
              .min(1)
              .describe("Routing name, alias, variant, or slug to resolve."),
            domains: z
              .array(z.enum(DOMAIN_ENUM_VALUES))
              .optional()
              .describe("AgMoBench domains to include (default: all)."),
          },
        },
        handlers.resolve_routing_name,
      );
    },
    routing_compare: () => {
      server.registerTool(
        "routing_compare",
        {
          description:
            "Compare routing-tier models (e.g. 'haiku' vs 'sonnet' vs 'opus') on AgMoBench domains, cost, and speed. Designed for routing decisions — shows which tier is best for each domain and the cost/quality trade-off.",
          inputSchema: {
            names: z
              .array(z.string().min(1))
              .min(2)
              .max(10)
              .describe(
                "Routing names to compare (e.g. ['haiku', 'sonnet', 'opus']).",
              ),
            domains: z
              .array(z.enum(DOMAIN_ENUM_VALUES))
              .optional()
              .describe("AgMoBench domains to compare (default: all)."),
          },
        },
        handlers.routing_compare,
      );
    },
    list_model_families: () => {
      server.registerTool(
        "list_model_families",
        {
          description:
            "List all model families available for routing. Each family maps a routing name (e.g. 'opus') to AgMoDB model slugs with cost tier and domain strengths.",
          inputSchema: {
            costTier: z
              .enum(["budget", "mid", "premium"])
              .optional()
              .describe("Filter by cost tier."),
            provider: z.string().optional().describe("Filter by provider."),
          },
        },
        handlers.list_model_families,
      );
    },
  };

  for (const name of toolNames) {
    registerByName[name]();
  }

  return { server, store, profile, handlers, toolNames };
}

export async function main(
  argv: string[] = process.argv.slice(2),
  env: EnvMap = process.env,
): Promise<void> {
  const cliProfile = parseProfileArg(argv);
  const profile = resolveMcpProfile(cliProfile, env);
  const source = resolveSnapshotSource(argv, env);
  const refreshMs = resolveRefreshMs(argv, env);

  const { server, store, toolNames } = createInterrankServer({
    source,
    refreshMs,
    profile,
    env,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Stderr logging only, so stdout remains clean JSON-RPC stream.
  // initialize returns without blocking on the snapshot load (700-900ms).
  // Prefetch in the background so the first tool call usually hits a primed cache;
  // SnapshotStore coalesces any overlap with that first call onto one fetch.
  console.error(
    `interrank MCP server started — profile: ${profile} (${toolNames.length} tools), source: ${sourceLabel(source)}`,
  );
  store.get().catch((err) => {
    console.error(
      `interrank snapshot prefetch failed (will retry on first tool call): ${err instanceof Error ? err.message : String(err)}`,
    );
  });
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(resolve(entry)).href === import.meta.url;
  }
}

if (isDirectExecution()) {
  main().catch((error) => {
    console.error("Failed to start interrank MCP server:", error);
    process.exit(1);
  });
}
