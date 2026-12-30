import { type McpServerConfig, omitUndefined, SecurityGuardError } from "#shared/kernel/index.ts";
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

interface McpServerSelection {
  readonly servers: readonly McpServerConfig[] | undefined;
  readonly stage: string;
  readonly mcpSecrets?: Readonly<Record<string, string>> | undefined;
  readonly allowInsecureLocalHttp?: boolean | undefined;
}

function isAllowedInStage({ allowedStages }: McpServerConfig, stage: string): boolean {
  return allowedStages === undefined || allowedStages.length === 0 || allowedStages.includes(stage);
}

function resolveServerEntry(
  server: McpServerConfig,
  { allowInsecureLocalHttp, mcpSecrets }: McpServerSelection,
): ResolvedMcpServerEntry {
  const isRemote = server.transport === "http" || server.transport === "sse";
  if (isRemote && server.url !== undefined) {
    validateOtlpEndpoint(server.url, { allowInsecureLocalHttp });
  }
  return Object.freeze({
    name: server.name,
    transport: server.transport,
    ...omitUndefined({
      command: server.command,
      args: server.args && Object.freeze([...server.args]),
      url: server.url,
    }),
    env: resolveServerEnv(server.envSecretRefs, mcpSecrets),
  });
}

export function selectMcpServersForStage(
  params: McpServerSelection,
): readonly ResolvedMcpServerEntry[] {
  return Object.freeze(
    (params.servers ?? [])
      .filter((server) => isAllowedInStage(server, params.stage))
      .map((server) => resolveServerEntry(server, params)),
  );
}

export function hideEnvFromServers(
  entries: readonly ResolvedMcpServerEntry[],
  names: readonly string[],
): readonly ResolvedMcpServerEntry[] {
  const blanks = Object.fromEntries(names.map((name) => [name, ""]));
  return entries.map((entry) => ({ ...entry, env: { ...blanks, ...entry.env } }));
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
    map[entry.name] = { type: entry.transport, url: entry.url };
  }
  return map;
}

export function writeMcpConfigForHarness(
  layout: IsolatedHomeLayout,
  entries: readonly ResolvedMcpServerEntry[],
): string | undefined {
  if (entries.length === 0) {
    return undefined;
  }
  return layout.writeFile(
    "home/.claude-mcp.json",
    JSON.stringify({ mcpServers: buildJsonMcpServerMap(entries) }, null, 2),
  );
}
