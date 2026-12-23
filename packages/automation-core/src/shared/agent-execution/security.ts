/**
 * Path traversal guards, symlink escape checks, secret scrubbing, and isolated file writes.
 */

import fs from "node:fs";
import path from "node:path";
import {
  type AgentCredential,
  SecurityGuardError,
} from "#shared/kernel/index.ts";
import { redactSensitiveTokens } from "#shared/runtime/token-redaction.ts";
import { collectSecretValues } from "#shared/secrets/index.ts";

function isWithinDirectory(rootDir: string, candidatePath: string): boolean {
  const relative = path.relative(rootDir, candidatePath);
  if (relative === "") {
    return true;
  }
  return !relative.startsWith("..") && !path.isAbsolute(relative);
}

function resolveExistingAncestor(targetPath: string): {
  readonly existingPath: string;
  readonly remainder: readonly string[];
} {
  const parts: string[] = [];
  let cursor = path.resolve(targetPath);
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    parts.unshift(path.basename(cursor));
    cursor = parent;
  }
  return { existingPath: cursor, remainder: parts };
}

/**
 * Ensures an output file path stays inside `baseDir` and never traverses a symlink escape.
 */
export function assertSafeSyncOutPath(
  baseDir: string,
  candidatePath: string,
): string {
  const trimmed = candidatePath.trim();
  if (trimmed === "" || trimmed.includes("\0")) {
    throw new SecurityGuardError(
      "INVALID_OUTPUT_PATH",
      "output path must be non-empty without null bytes",
    );
  }
  const realBase = fs.existsSync(baseDir)
    ? fs.realpathSync(baseDir)
    : path.resolve(baseDir);
  const resolvedCandidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(realBase, trimmed);

  if (!isWithinDirectory(realBase, resolvedCandidate)) {
    throw new SecurityGuardError(
      "PATH_TRAVERSAL",
      `output path "${candidatePath}" escapes base directory "${baseDir}"`,
    );
  }

  const ancestor = resolveExistingAncestor(resolvedCandidate);
  const realAncestor = fs.realpathSync(ancestor.existingPath);
  const realFinal = path.resolve(realAncestor, ...ancestor.remainder);
  if (!isWithinDirectory(realBase, realFinal)) {
    throw new SecurityGuardError(
      "SYMLINK_ESCAPE",
      `output path "${candidatePath}" traverses a symlink outside "${baseDir}"`,
    );
  }

  if (
    fs.existsSync(resolvedCandidate) &&
    fs.lstatSync(resolvedCandidate).isSymbolicLink()
  ) {
    throw new SecurityGuardError(
      "SYMLINK_ESCAPE",
      `output path "${candidatePath}" cannot be a symbolic link`,
    );
  }
  return realFinal;
}

/** Guards harness-owned config keys so Stage overrides cannot overwrite security settings. */
export function assertNoOwnedConfigKeys(
  config: Readonly<Record<string, unknown>>,
  ownedKeys: readonly string[],
): void {
  const owned = new Set(ownedKeys);
  for (const key of Object.keys(config)) {
    if (owned.has(key)) {
      throw new SecurityGuardError(
        "OWNED_CONFIG_KEY_VIOLATION",
        `override configuration must not set harness-owned key "${key}"`,
      );
    }
  }
}

function normalizeSecretsList(
  credentialOrSecrets: AgentCredential | readonly string[] | undefined,
): readonly string[] {
  if (credentialOrSecrets === undefined) {
    return Object.freeze([]);
  }
  if (Array.isArray(credentialOrSecrets)) {
    return Object.freeze(
      [
        ...new Set(
          credentialOrSecrets.filter(
            (val) => typeof val === "string" && val.length > 0,
          ),
        ),
      ].sort((left, right) => right.length - left.length),
    );
  }
  return collectSecretValues(credentialOrSecrets);
}

/** Checks whether text contains any resolved credential value or nested structured token. */
export function holdsCredential(
  text: string,
  credentialOrSecrets: AgentCredential | readonly string[] | undefined,
): boolean {
  if (text === "") {
    return false;
  }
  const secrets = normalizeSecretsList(credentialOrSecrets);
  for (const secret of secrets) {
    if (secret.length >= 3 && text.includes(secret)) {
      return true;
    }
  }
  return false;
}

/** Replaces every secret substring (longest-first), then every token shape, with `[REDACTED]`. */
export function scrubCredentials(
  text: string,
  credentialOrSecrets: AgentCredential | readonly string[] | undefined,
): string {
  if (text === "") {
    return "";
  }
  const secrets = normalizeSecretsList(credentialOrSecrets);
  let output = text;
  for (const secret of secrets) {
    if (secret.length >= 3 && output.includes(secret)) {
      output = output.split(secret).join("[REDACTED]");
    }
  }
  return redactSensitiveTokens(output);
}

/** Recursively scrubs secret substrings across nested JSON-compatible values. */
export function scrubValueCredentials(
  value: unknown,
  credentialOrSecrets: AgentCredential | readonly string[] | undefined,
): unknown {
  const secrets = normalizeSecretsList(credentialOrSecrets);
  if (typeof value === "string") {
    return scrubCredentials(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubValueCredentials(item, secrets));
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = scrubValueCredentials(entry, secrets);
    }
    return out;
  }
  return value;
}

/** Atomically writes an isolated config or output file with restrictive mode (`0o600` default). */
export function writeIsolatedOutputFile(
  baseDir: string,
  filePath: string,
  content: string,
  mode = 0o600,
): string {
  const safePath = assertSafeSyncOutPath(baseDir, filePath);
  fs.mkdirSync(path.dirname(safePath), { recursive: true, mode: 0o700 });
  const tempPath = `${safePath}.tmp-${process.pid}`;
  fs.writeFileSync(tempPath, content, { encoding: "utf8", mode });
  fs.chmodSync(tempPath, mode);
  fs.renameSync(tempPath, safePath);
  return safePath;
}

export function writeOutputArtifact(
  outputDir: string,
  fileName: string,
  content: string,
): string {
  return writeIsolatedOutputFile(
    outputDir,
    path.join(outputDir, fileName),
    content,
  );
}
