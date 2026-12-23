/**
 * Orthogonal secret-resolution providers (`oidc-token-broker`, `vault-exec`,
 * `custom-command`, `env`) executing without shell expansion.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  type AgentCredential,
  type AuthMode,
  type SecretProvider,
  SecurityGuardError,
} from "#shared/kernel/index.ts";
import { parseStructuredAgentCredential } from "./credential-extract.ts";

const execFileAsync = promisify(execFile);

export type SecretCommandExecutor = (
  command: string,
  args: readonly string[],
  options: {
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
  },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export type SecretHttpFetch = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
    readonly signal?: AbortSignal | undefined;
  },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly text: () => Promise<string>;
}>;

export interface ResolveSecretOptions {
  readonly provider: SecretProvider;
  readonly authMode: AuthMode;
  readonly envVar: string;
  readonly secretName: string;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly command?: readonly string[] | undefined;
  readonly brokerUrl?: string | undefined;
  readonly oidcToken?: string | undefined;
  readonly allowInsecureLocalHttp?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly executor?: SecretCommandExecutor | undefined;
  readonly fetchFn?: SecretHttpFetch | undefined;
}

function buildSanitizedEnv(
  sourceEnv: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  const clean: Record<string, string> = {};
  for (const [key, val] of Object.entries(sourceEnv)) {
    if (typeof val === "string") {
      clean[key] = val;
    }
  }
  return Object.freeze(clean);
}

const defaultCommandExecutor: SecretCommandExecutor = async (
  command,
  args,
  options,
) => {
  const result = await execFileAsync(command, [...args], {
    env: options.env,
    timeout: options.timeoutMs,
    maxBuffer: 1024 * 1024,
    shell: false,
    encoding: "utf8",
  });
  return { stdout: result.stdout, stderr: result.stderr };
};

function validateBrokerEndpoint(
  rawUrl: string,
  allowInsecureLocalHttp: boolean,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SecurityGuardError(
      "SECRET_BROKER_URL_INVALID",
      "invalid OIDC broker URL",
    );
  }
  if (parsed.protocol === "https:") {
    return parsed;
  }
  const isLoopback =
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "[::1]" ||
    parsed.hostname === "localhost";
  if (allowInsecureLocalHttp && parsed.protocol === "http:" && isLoopback) {
    return parsed;
  }
  throw new SecurityGuardError(
    "SECRET_BROKER_URL_INVALID",
    "OIDC token broker endpoint must use https",
  );
}

async function resolveViaCommand(
  options: ResolveSecretOptions,
  timeoutMs: number,
): Promise<AgentCredential> {
  const [binary, ...args] = options.command ?? [];
  if (binary === undefined || binary.trim() === "") {
    throw new SecurityGuardError(
      "SECRET_COMMAND_MISSING",
      `secret provider "${options.provider}" requires a command array`,
    );
  }
  const run = options.executor ?? defaultCommandExecutor;
  const output = await run(binary, args, {
    env: buildSanitizedEnv(options.env ?? process.env),
    timeoutMs,
  });
  return parseStructuredAgentCredential(output.stdout, options);
}

async function resolveViaOidcBroker(
  options: ResolveSecretOptions,
  timeoutMs: number,
): Promise<AgentCredential> {
  if (options.brokerUrl === undefined || options.brokerUrl.trim() === "") {
    throw new SecurityGuardError(
      "SECRET_BROKER_URL_INVALID",
      "oidc-token-broker requires brokerUrl",
    );
  }
  if (options.oidcToken === undefined || options.oidcToken.trim() === "") {
    throw new SecurityGuardError(
      "SECRET_MISSING",
      "oidc-token-broker requires an OIDC token",
    );
  }
  const endpoint = validateBrokerEndpoint(
    options.brokerUrl.trim(),
    options.allowInsecureLocalHttp === true,
  );
  const fetchFn: SecretHttpFetch =
    options.fetchFn ??
    ((url, init) =>
      fetch(url, {
        method: init.method,
        headers: { ...init.headers },
        body: init.body,
        ...(init.signal !== undefined ? { signal: init.signal } : {}),
      }));
  const response = await fetchFn(endpoint.toString(), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${options.oidcToken.trim()}`,
    },
    body: JSON.stringify({
      secretName: options.secretName,
      envVar: options.envVar,
      authMode: options.authMode,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new SecurityGuardError(
      "SECRET_BROKER_FAILED",
      `OIDC token broker returned HTTP ${response.status}`,
    );
  }
  const bodyText = await response.text();
  return parseStructuredAgentCredential(bodyText, options);
}

/**
 * Resolves a runtime `AgentCredential` via one of the 4 supported secret providers without shell expansion.
 */
export async function resolveSecretCredential(
  options: ResolveSecretOptions,
): Promise<AgentCredential> {
  const timeoutMs = options.timeoutMs ?? 10_000;

  switch (options.provider) {
    case "env": {
      const rawValue = (options.env ?? process.env)[options.envVar] ?? "";
      return parseStructuredAgentCredential(rawValue, options);
    }
    case "vault-exec":
    case "custom-command":
      return resolveViaCommand(options, timeoutMs);
    case "oidc-token-broker":
      return resolveViaOidcBroker(options, timeoutMs);
  }
}
