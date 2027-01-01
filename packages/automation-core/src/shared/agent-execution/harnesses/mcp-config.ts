import { type McpServerConfig, omitUndefined, SecurityGuardError } from "#shared/kernel/index.ts";
import { validateOtlpEndpoint } from "#shared/telemetry/index.ts";

import type { IsolatedHomeLayout } from "./isolated-home.ts";

export interface ResolvedMcpServerEntry {
  readonly name: string;
  readonly transport: "stdio" | "http" | "sse";
  readonly command?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly url?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly env: Readonly<Record<string, string>>;
}

function requireSecret(
  refName: string,
  mcpSecrets: Readonly<Record<string, string>> | undefined,
): string {
  const val = mcpSecrets?.[refName];
  if (val === undefined || val === "") {
    throw new SecurityGuardError(
      "MCP_SECRET_MISSING",
      `MCP server references missing secret "${refName}"`,
    );
  }
  return val;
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
    resolved[refName] = requireSecret(refName, mcpSecrets);
  }
  return Object.freeze(resolved);
}

function requireHeaderSecret(
  refName: string,
  declaredSecrets: Readonly<Record<string, string>>,
): string {
  const val = requireSecret(refName, declaredSecrets);
  if (/^\s|[\r\n]|\s$/u.test(val)) {
    throw new SecurityGuardError(
      "MCP_SECRET_MALFORMED",
      `secret "${refName}" cannot go into an MCP server header: it has a line break, or a space at its start or end`,
    );
  }
  return val;
}

function resolveHeaders(
  headers: Readonly<Record<string, string>>,
  declaredSecrets: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  return Object.freeze(
    Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [
        name,
        value.replace(/\$\{([^}]*)\}/gu, (_, refName: string) =>
          requireHeaderSecret(refName, declaredSecrets),
        ),
      ]),
    ),
  );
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
  const env = resolveServerEnv(server.envSecretRefs, mcpSecrets);
  return Object.freeze({
    name: server.name,
    transport: server.transport,
    ...omitUndefined({
      command: server.command,
      args: server.args && Object.freeze([...server.args]),
      url: server.url,
      headers: server.headers && resolveHeaders(server.headers, env),
    }),
    env,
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

function buildJsonMcpServerMap(
  entries: readonly ResolvedMcpServerEntry[],
  hiddenEnvNames: readonly string[],
): Record<string, Record<string, unknown>> {
  const blanks = Object.fromEntries(hiddenEnvNames.map((name) => [name, ""]));
  const map: Record<string, Record<string, unknown>> = {};
  for (const entry of entries) {
    if (entry.transport === "stdio") {
      const env = { ...blanks, ...entry.env };
      map[entry.name] = {
        command: entry.command,
        args: [...(entry.args ?? [])],
        ...(Object.keys(env).length > 0 ? { env } : {}),
      };
      continue;
    }
    map[entry.name] = {
      type: entry.transport,
      url: entry.url,
      ...omitUndefined({ headers: entry.headers }),
    };
  }
  return map;
}

export function writeMcpConfigForHarness(
  layout: IsolatedHomeLayout,
  entries: readonly ResolvedMcpServerEntry[],
  hiddenEnvNames: readonly string[] = [],
): string | undefined {
  if (entries.length === 0) {
    return undefined;
  }
  return layout.writeFile(
    "home/.claude-mcp.json",
    JSON.stringify({ mcpServers: buildJsonMcpServerMap(entries, hiddenEnvNames) }, null, 2),
  );
}
