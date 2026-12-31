import fs from "node:fs";

import { type AuthMode, SecurityGuardError } from "#shared/kernel/index.ts";

export const DEFAULT_CLAUDE_MANAGED_SETTINGS_PATH = "/etc/claude-code/managed-settings.json";
export const PINNED_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
const LOOPBACK_HOSTS: readonly string[] = Object.freeze(["127.0.0.1", "[::1]"]);

export interface ManagedSettingsIo {
  readonly open?: ((file: string, flags: number) => number) | undefined;
  readonly fstat?:
    | ((fd: number) => { readonly mode: number; readonly uid: number; isFile?: () => boolean })
    | undefined;
  readonly read?: ((fd: number, encoding: BufferEncoding) => string) | undefined;
  readonly close?: ((fd: number) => void) | undefined;
  readonly authMode?: AuthMode | undefined;
  readonly loopbackBaseUrl?: string | undefined;
}

export function resolveExpectedAnthropicBaseUrl(optIn: string | undefined): {
  readonly baseUrl?: string | undefined;
  readonly problem?: string | undefined;
} {
  const text = (optIn ?? "").trim();
  if (text === "") return { baseUrl: PINNED_ANTHROPIC_BASE_URL };
  let url: URL | null = null;
  try {
    url = new URL(text);
  } catch {
    url = null;
  }
  const loopback =
    url !== null &&
    url.protocol === "http:" &&
    LOOPBACK_HOSTS.includes(url.hostname) &&
    url.port !== "" &&
    url.port !== "0" &&
    text === `http://${url.host}`;
  return loopback
    ? { baseUrl: text }
    : {
        problem: `loopback-base-url ${JSON.stringify(text)} is not exactly http://127.0.0.1:<port> or http://[::1]:<port>`,
      };
}

function managedSettingsProblem(settings: unknown, baseUrl: string): string | null {
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
    return "does not pin apiKeyHelper";
  }
  const rec = settings as Record<string, unknown>;
  if (!Object.hasOwn(rec, "apiKeyHelper")) {
    return "does not pin apiKeyHelper";
  }
  const env =
    typeof rec.env === "object" && rec.env !== null && !Array.isArray(rec.env)
      ? (rec.env as Record<string, unknown>)
      : undefined;
  if (env?.ANTHROPIC_BASE_URL !== baseUrl) {
    return `does not pin env.ANTHROPIC_BASE_URL to ${baseUrl}`;
  }
  const permissions =
    typeof rec.permissions === "object" &&
    rec.permissions !== null &&
    !Array.isArray(rec.permissions)
      ? (rec.permissions as Record<string, unknown>)
      : undefined;
  if (permissions?.disableBypassPermissionsMode !== "disable") {
    return 'does not set permissions.disableBypassPermissionsMode to "disable"';
  }
  const managedHooksOnly =
    typeof rec.allowManagedHooksOnly === "boolean" && rec.allowManagedHooksOnly;
  const hooksDisabled = typeof rec.disableAllHooks === "boolean" && rec.disableAllHooks;
  if (!managedHooksOnly && !hooksDisabled) {
    return "sets neither allowManagedHooksOnly nor disableAllHooks to true";
  }
  return null;
}

function openManagedSettingsFd(
  filePath: string,
  open: (file: string, flags: number) => number,
): number {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  try {
    return open(filePath, openFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ELOOP") {
      throw new SecurityGuardError(
        "MANAGED_SETTINGS_INVALID",
        `${filePath} must not be a symbolic link`,
      );
    }
    throw new SecurityGuardError(
      "MANAGED_SETTINGS_INVALID",
      `${filePath} is missing: write a root-owned managed settings file there before runner isolation, with apiKeyHelper, env.ANTHROPIC_BASE_URL, permissions.disableBypassPermissionsMode set to "disable", and allowManagedHooksOnly or disableAllHooks`,
    );
  }
}

function assertManagedSettingsFileStat(
  filePath: string,
  info: { readonly mode: number; readonly uid: number; isFile?: () => boolean },
): void {
  const isRegularFile =
    typeof info.isFile === "function"
      ? info.isFile()
      : (info.mode & fs.constants.S_IFMT) === fs.constants.S_IFREG;
  if (!isRegularFile) {
    throw new SecurityGuardError("MANAGED_SETTINGS_INVALID", `${filePath} is not a regular file`);
  }
  if (info.uid !== 0) {
    throw new SecurityGuardError("MANAGED_SETTINGS_INVALID", `${filePath} is not owned by root`);
  }
  if ((info.mode & 0o022) !== 0) {
    throw new SecurityGuardError(
      "MANAGED_SETTINGS_INVALID",
      `${filePath} is writable by group or others`,
    );
  }
}

export function verifyClaudeManagedSettings(
  filePath: string = DEFAULT_CLAUDE_MANAGED_SETTINGS_PATH,
  io: ManagedSettingsIo = {},
): void {
  const { baseUrl, problem } = resolveExpectedAnthropicBaseUrl(io.loopbackBaseUrl);
  if (problem !== undefined || baseUrl === undefined) {
    throw new SecurityGuardError("MANAGED_SETTINGS_INVALID", problem ?? "invalid base URL");
  }
  if (baseUrl !== PINNED_ANTHROPIC_BASE_URL && io.authMode !== "metered-api-key") {
    throw new SecurityGuardError(
      "LOOPBACK_BASE_URL_FORBIDDEN_FOR_AUTH_MODE",
      `loopback-base-url is allowed only with metered-api-key credentials, not ${io.authMode ?? "unspecified"}: an OAuth token may not be routed through a caller-run proxy`,
    );
  }
  const open = io.open ?? ((file, flags) => fs.openSync(file, flags));
  const fstat = io.fstat ?? ((fd) => fs.fstatSync(fd));
  const read = io.read ?? ((fd, encoding) => fs.readFileSync(fd, encoding));
  const close = io.close ?? ((fd) => fs.closeSync(fd));

  const fd = openManagedSettingsFd(filePath, open);
  let settings: unknown;
  try {
    assertManagedSettingsFileStat(filePath, fstat(fd));
    try {
      settings = JSON.parse(read(fd, "utf8"));
    } catch {
      throw new SecurityGuardError("MANAGED_SETTINGS_INVALID", `${filePath} is not JSON`);
    }
  } finally {
    close(fd);
  }

  const wrong = managedSettingsProblem(settings, baseUrl);
  if (wrong !== null) {
    throw new SecurityGuardError("MANAGED_SETTINGS_INVALID", `${filePath} ${wrong}`);
  }
}
