import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "vitest";

const manifest = (path: string) => JSON.parse(readFileSync(path, "utf8"));

test("Alephrank preserves a single Interrank installation in both hosts", () => {
  const kimi = manifest("kimi.plugin.json");
  expect(kimi.interface.displayName).toBe("Alephrank");
  for (const plugin of [manifest(".claude-plugin/plugin.json"), kimi]) {
    expect(plugin.name).toBe("interrank");
    expect(Object.keys(plugin.mcpServers)).toEqual(["interrank"]);
    expect(plugin.mcpServers.interrank.args[0]).toMatch(/\/launch-interrank\.sh$/);
  }
  expect(manifest("package.json").name).toBe("interrank");
});

async function inspectLauncher(name: string) {
  const client = new Client({ name: "compatibility-test", version: "1" });
  const transport = new StdioClientTransport({
    command: "bash",
    args: [resolve("scripts", name), "--snapshot-path", resolve("agmodb-snapshot.json.gz")],
    env: { AGMODB_GITHUB_TOKEN: "offline-fixture" },
    stderr: "ignore",
  });
  const errors: Error[] = [];
  client.onerror = error => errors.push(error);
  try {
    await client.connect(transport);
    expect(client.getServerVersion()).toMatchObject({ name: "interrank", title: "Alephrank" });
    const { tools } = await client.listTools();
    const result = await client.callTool({
      name: "recommend_model",
      arguments: { task: "Review a TypeScript change" },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toBeDefined();
    expect(errors).toEqual([]);
    return { tools, packet: result.structuredContent };
  } finally {
    await client.close();
  }
}

test("both launchers expose identical MCP tools and decision packets", async () => {
  const original = await inspectLauncher("launch-interrank.sh");
  expect(await inspectLauncher("launch-alephrank.sh")).toEqual(original);
}, 30_000);
