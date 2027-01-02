import fs from "node:fs";
import path from "node:path";

import { SecurityGuardError } from "#shared/kernel/index.ts";

import { SUBAGENT_DENY_RULES } from "./subagents.ts";
import { WEB_DENY_RULES } from "./tools.ts";

export const SHARED_SETTINGS_FILE = "components/global-agent-settings/rendered/claude-code.json";

function parseDenyRules(file: string): readonly string[] | undefined {
  try {
    const settings = JSON.parse(fs.readFileSync(file, "utf8")) as {
      permissions?: { deny?: unknown };
    } | null;
    const deny = settings?.permissions?.deny;
    const isRules =
      Array.isArray(deny) &&
      deny.length > 0 &&
      deny.every((rule) => typeof rule === "string" && rule.trim() !== "");
    return isRules ? (deny as string[]) : undefined;
  } catch {
    return undefined;
  }
}

function readSharedRefusals(standardsDir: string | undefined): readonly string[] {
  if (standardsDir === undefined) return [];
  const file = path.join(standardsDir, SHARED_SETTINGS_FILE);
  const rules = parseDenyRules(file);
  if (rules === undefined) {
    throw new SecurityGuardError(
      "SHARED_REFUSALS_UNREADABLE",
      `the owner's shared refusals cannot be read at ${file}: it must be JSON with a non-empty list of rules in permissions.deny. Fix: re-run the job if the standards download failed, or restore the file on main in melodic-software/standards. Not a fix: a copy of the rules here.`,
    );
  }
  return rules;
}

export function collectDenyRules(standardsDir: string | undefined): readonly string[] {
  return [
    ...new Set([...WEB_DENY_RULES, ...SUBAGENT_DENY_RULES, ...readSharedRefusals(standardsDir)]),
  ];
}
