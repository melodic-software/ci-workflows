/**
 * Declarative `execution.mcpServers` generator rendering least-privilege MCP configuration
 * inside each harness driver's isolated `$HOME` layout.
 */

import {
  type HarnessId,
  type McpServerConfig,
  SecurityGuardError,
} from "#shared/kernel/index.ts";
import { validateOtlpEndpoint } from "#shared/telemetry/index.ts";
import type { IsolatedHomeLayout } from "./isolated-home.ts";

export interface ResolvedMcpServerEntry {
  readonly name: string;
  readonly transport: "stdio" | "http" | "sse";
  readonly command?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly url?: string | undefined;
  readonly env: Readonly<Record<string, string>>;
}

function resolveServerEnv(
  refs: readonly string[] | undefined,
  mcpSecrets: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> {
  if (refs === undefined || refs.length === 0) {
    return Object.freeze({});
  }
  const resolved: Record<string, string> = {};
  for (const refName of refs) {
    const val = mcpSecrets?.[refName];
    if (val === undefined || val === "") {
      throw new SecurityGuardError(
        "MCP_SECRET_MISSING",
        `MCP server references missing secret "${refName}"`,
      );
    }
    resolved[refName] = val;
  }
  return Object.freeze(resolved);
}

/** Filters `execution.mcpServers` for the current stage and resolves declared secret refs. */
export function selectMcpServersForStage(params: {
  readonly servers: readonly McpServerConfig[] | undefined;
  readonly stage: string;
  readonly mcpSecrets?: Readonly<Record<string, string>> | undefined;
  readonly allowInsecureLocalHttp?: boolean | undefined;
}): readonly ResolvedMcpServerEntry[] {
  if (params.servers === undefined || params.servers.length === 0) {
    return Object.freeze([]);
  }
  const selected: ResolvedMcpServerEntry[] = [];
  for (const server of params.servers) {
    if (
      server.allowedStages !== undefined &&
      server.allowedStages.length > 0 &&
      !server.allowedStages.includes(params.stage)
    ) {
      continue;
    }
    if (
      (server.transport === "http" || server.transport === "sse") &&
      server.url !== undefined
    ) {
      validateOtlpEndpoint(server.url, {
        allowInsecureLocalHttp: params.allowInsecureLocalHttp,
      });
    }
    selected.push(
      Object.freeze({
        name: server.name,
        transport: server.transport,
        ...(server.command !== undefined ? { command: server.command } : {}),
        ...(server.args !== undefined
          ? { args: Object.freeze([...server.args]) }
          : {}),
        ...(server.url !== undefined ? { url: server.url } : {}),
        env: resolveServerEnv(server.envSecretRefs, params.mcpSecrets),
      }),
    );
  }
  return Object.freeze(selected);
}

function buildJsonMcpServerMap(
  entries: readonly ResolvedMcpServerEntry[],
): Record<string, Record<string, unknown>> {
  const map: Record<string, Record<string, unknown>> = {};
  for (const entry of entries) {
    if (entry.transport === "stdio") {
      map[entry.name] = {
        command: entry.command,
        args: [...(entry.args ?? [])],
        ...(Object.keys(entry.env).length > 0 ? { env: entry.env } : {}),
      };
      continue;
    }
    map[entry.name] = {
      type: entry.transport,
      url: entry.url,
    };
  }
  return map;
}

function formatTomlStringArray(items: readonly string[]): string {
  return `[${items.map((item) => JSON.stringify(item)).join(", ")}]`;
}

export function formatCodexMcpToml(
  entries: readonly ResolvedMcpServerEntry[],
): string {
  const blocks: string[] = [];
  for (const entry of entries) {
    blocks.push(`[mcp_servers.${JSON.stringify(entry.name)}]`);
    if (entry.transport === "stdio" && entry.command !== undefined) {
      blocks.push(`command = ${JSON.stringify(entry.command)}`);
      if (entry.args !== undefined && entry.args.length > 0) {
        blocks.push(`args = ${formatTomlStringArray(entry.args)}`);
      }
      if (Object.keys(entry.env).length > 0) {
        blocks.push(`[mcp_servers.${JSON.stringify(entry.name)}.env]`);
        for (const [k, v] of Object.entries(entry.env)) {
          blocks.push(`${JSON.stringify(k)} = ${JSON.stringify(v)}`);
        }
      }
    } else if (entry.url !== undefined) {
      blocks.push(`url = ${JSON.stringify(entry.url)}`);
    }
    blocks.push("");
  }
  return blocks.join("\n");
}

/** Materializes harness-specific MCP config inside the isolated `$HOME` and returns its path or object. */
export function writeMcpConfigForHarness(params: {
  readonly harness: HarnessId;
  readonly layout: IsolatedHomeLayout;
  readonly entries: readonly ResolvedMcpServerEntry[];
}): {
  readonly configPath?: string | undefined;
  readonly serverMap: Record<string, unknown>;
} {
  if (params.entries.length === 0) {
    return { serverMap: {} };
  }
  const serverMap = buildJsonMcpServerMap(params.entries);
  switch (params.harness) {
    case "claude-code": {
      const configPath = params.layout.writeFile(
        "home/.claude-mcp.json",
        JSON.stringify({ mcpServers: serverMap }, null, 2),
      );
      return { configPath, serverMap };
    }
    case "gemini-cli":
    case "codex-cli":
    case "opencode":
    case "openai-compatible-http":
      return { serverMap };
  }
}
