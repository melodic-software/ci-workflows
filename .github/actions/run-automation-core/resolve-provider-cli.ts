import { readFileSync } from "node:fs";
import process from "node:process";

interface ProviderCliEntry {
  readonly installable?: boolean | undefined;
  readonly package?: string | undefined;
  readonly bin?: string | undefined;
  readonly defaultVersion?: string | undefined;
  readonly allowLatest?: boolean | undefined;
  readonly versionEnv?: string | undefined;
  readonly versionFlag?: string | undefined;
  readonly credentialEnv?: string | undefined;
  readonly credentialIsMetered?: boolean | undefined;
  readonly missingCredentialMessage?: string | undefined;
}

interface ProviderCliManifest {
  readonly semverPattern: string;
  readonly providers: Readonly<Record<string, ProviderCliEntry>>;
}

const PROVIDER_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  anthropic: "claude",
  "claude-code": "claude",
  openai: "codex",
  "codex-cli": "codex",
  google: "gemini",
  "gemini-cli": "gemini",
});

export function resolveProviderCliInstall(
  manifest: ProviderCliManifest,
  provider: string,
  env: Readonly<Record<string, string | undefined>>,
): {
  readonly action: "noop" | "skip" | "install";
  readonly line: string;
  readonly stderr?: string | undefined;
} {
  const normalized = PROVIDER_ALIASES[provider] ?? provider;
  const entry = manifest.providers[normalized];
  if (!entry) {
    throw new Error(`Unsupported provider CLI: ${provider}`);
  }
  if (entry.installable === false) {
    return { action: "noop", line: "noop\n" };
  }
  const hasCred =
    (entry.credentialEnv &&
      env[entry.credentialEnv] === "true" &&
      (!entry.credentialIsMetered ||
        env.METERED_API_KEYS_ENABLED === "true")) ||
    env.HAS_AGENT_CREDENTIAL === "true";
  if (!hasCred) {
    return {
      action: "skip",
      line: "skip\n",
      stderr: `${entry.missingCredentialMessage ?? "Credential unset."}\n`,
    };
  }
  const rawVersion = entry.versionEnv ? env[entry.versionEnv] : undefined;
  const version =
    rawVersion && rawVersion.length > 0
      ? rawVersion
      : (entry.defaultVersion ?? "");
  const semverRe = new RegExp(manifest.semverPattern, "u");
  const valid =
    (entry.allowLatest === true && version === "latest") ||
    semverRe.test(version);
  if (!valid) {
    throw new Error(`Invalid ${entry.versionFlag ?? "version"}: ${version}`);
  }
  return {
    action: "install",
    line: `install\t${entry.package ?? ""}\t${entry.bin ?? ""}\t${version}\n`,
  };
}

if (process.argv[1]?.endsWith("resolve-provider-cli.ts")) {
  const manifestPath = process.env.MANIFEST_PATH ?? "";
  const provider = process.env.PROVIDER_NAME ?? process.env.ADAPTER_NAME ?? "";
  const manifest = JSON.parse(
    readFileSync(manifestPath, "utf8"),
  ) as ProviderCliManifest;
  const result = resolveProviderCliInstall(manifest, provider, process.env);
  if (result.stderr) process.stderr.write(result.stderr);
  process.stdout.write(result.line);
}
