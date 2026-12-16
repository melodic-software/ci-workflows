/**
 * Seam parsers (`secrets`, `compute`, `checks`, `workTracking`, `telemetry`)
 * for `automation.json`. Zero Node builtins, zero I/O.
 */

import { DEFAULT_AUTOMATION_CONFIG } from "./automation-config-defaults.ts";
import {
  isPlainObject,
  type RatchetMode,
  type Rejection,
  type ResolvedAutomationConfig,
  readOptBool,
  readOptEnum,
  readOptInt,
  readOptStr,
  readOptStrArr,
} from "./automation-config-types.ts";
import {
  AUTH_MODES,
  type AuthMode,
  SECRET_PROVIDERS,
} from "./domain-values.ts";

const RATCHET_MODES: readonly RatchetMode[] = ["off", "warn", "error"];
const WORK_TRACKING_PROVIDERS = [
  "github-issues",
  "linear",
  "jira",
  "azure-devops",
  "custom",
] as const;
const TELEMETRY_SINKS = [
  "step-summary",
  "jsonl-artifact",
  "otlp-http",
] as const;

function readStringMap(
  raw: unknown,
  fallback: Readonly<Record<string, string>>,
  path: string,
  rejections: Rejection[],
): Readonly<Record<string, string>> {
  if (raw === undefined) return fallback;
  if (!isPlainObject(raw)) {
    rejections.push({
      path,
      message: "Expected object",
      code: "invalid-object",
    });
    return fallback;
  }
  const map: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") map[k] = v;
    else
      rejections.push({
        path: `${path}.${k}`,
        message: "Expected string",
        code: "invalid-string",
      });
  }
  return map;
}

export function parseSecretsSeam(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["secrets"] {
  const d = DEFAULT_AUTOMATION_CONFIG.secrets;
  if (raw === undefined) return d;
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "secrets",
      message: "Expected object",
      code: "invalid-object",
    });
    return d;
  }
  const provider =
    readOptEnum(
      readOptStr(raw, "provider", "secrets", rejections),
      SECRET_PROVIDERS,
      "secrets.provider",
      rejections,
    ) ?? d.provider;
  const credentialModes: Record<string, AuthMode> = { ...d.credentialModes };
  if (raw.credentialModes !== undefined) {
    if (!isPlainObject(raw.credentialModes)) {
      rejections.push({
        path: "secrets.credentialModes",
        message: "Expected object",
        code: "invalid-object",
      });
    } else {
      for (const [k, v] of Object.entries(raw.credentialModes)) {
        const mode = readOptEnum(
          typeof v === "string" ? v : String(v),
          AUTH_MODES,
          `secrets.credentialModes.${k}`,
          rejections,
        );
        if (mode !== undefined) credentialModes[k] = mode;
      }
    }
  }
  const command = readOptStrArr(raw, "command", "secrets", rejections);
  return {
    provider,
    credentialModes,
    ...(command === undefined ? {} : { command }),
    envMapping: readStringMap(
      raw.envMapping,
      d.envMapping,
      "secrets.envMapping",
      rejections,
    ),
  };
}

export function parseComputeSeam(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["compute"] {
  const d = DEFAULT_AUTOMATION_CONFIG.compute;
  if (raw === undefined) return d;
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "compute",
      message: "Expected object",
      code: "invalid-object",
    });
    return d;
  }
  return {
    agentRunner:
      readOptStr(raw, "agentRunner", "compute", rejections) ?? d.agentRunner,
    controlRunner:
      readOptStr(raw, "controlRunner", "compute", rejections) ??
      d.controlRunner,
    tokenBrokerRunner:
      readOptStr(raw, "tokenBrokerRunner", "compute", rejections) ??
      d.tokenBrokerRunner,
    harnessRunners: readStringMap(
      raw.harnessRunners,
      d.harnessRunners,
      "compute.harnessRunners",
      rejections,
    ),
  };
}

export function parseWorkTrackingSeam(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["workTracking"] {
  const d = DEFAULT_AUTOMATION_CONFIG.workTracking;
  if (raw === undefined) return d;
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "workTracking",
      message: "Expected object",
      code: "invalid-object",
    });
    return d;
  }
  const provider =
    readOptEnum(
      readOptStr(raw, "provider", "workTracking", rejections),
      WORK_TRACKING_PROVIDERS,
      "workTracking.provider",
      rejections,
    ) ?? d.provider;
  const statusField =
    readOptStr(raw, "statusField", "workTracking", rejections) ?? d.statusField;
  const project = readOptStr(raw, "project", "workTracking", rejections);
  return {
    provider,
    statusField,
    ...(project === undefined ? {} : { project }),
  };
}

export function parseTelemetrySeam(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["telemetry"] {
  const d = DEFAULT_AUTOMATION_CONFIG.telemetry;
  if (raw === undefined) return d;
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "telemetry",
      message: "Expected object",
      code: "invalid-object",
    });
    return d;
  }
  return {
    otel: readOptBool(raw, "otel", "telemetry", rejections) ?? d.otel,
    stepSummary:
      readOptBool(raw, "stepSummary", "telemetry", rejections) ?? d.stepSummary,
    sink:
      readOptEnum(
        readOptStr(raw, "sink", "telemetry", rejections),
        TELEMETRY_SINKS,
        "telemetry.sink",
        rejections,
      ) ?? d.sink,
  };
}

function parseRatchetModeVal(
  raw: Readonly<Record<string, unknown>>,
  key: string,
  fallback: RatchetMode,
  rejections: Rejection[],
): RatchetMode {
  if (!(key in raw) || raw[key] === undefined) return fallback;
  const v = raw[key];
  if (typeof v === "boolean") return v ? "error" : "off";
  if (typeof v === "string") {
    return (
      readOptEnum(v, RATCHET_MODES, `checks.ratchets.${key}`, rejections) ??
      fallback
    );
  }
  rejections.push({
    path: `checks.ratchets.${key}`,
    message: "Invalid ratchet mode",
    code: "invalid-enum",
  });
  return fallback;
}

export function parseChecksSection(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["checks"] {
  const d = DEFAULT_AUTOMATION_CONFIG.checks;
  if (raw === undefined) return d;
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "checks",
      message: "Expected object",
      code: "invalid-object",
    });
    return d;
  }
  const languages =
    readOptStrArr(raw, "languages", "checks", rejections) ?? d.languages;
  let tools: ResolvedAutomationConfig["checks"]["tools"] = d.tools;
  if (raw.tools !== undefined) {
    if (Array.isArray(raw.tools)) {
      tools = readOptStrArr(raw, "tools", "checks", rejections) ?? d.tools;
    } else if (isPlainObject(raw.tools)) {
      const boolMap: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(raw.tools)) {
        if (typeof v === "boolean") boolMap[k] = v;
        else
          rejections.push({
            path: `checks.tools.${k}`,
            message: "Expected boolean",
            code: "invalid-boolean",
          });
      }
      tools = boolMap;
    } else {
      rejections.push({
        path: "checks.tools",
        message: "Expected array or boolean map",
        code: "invalid-type",
      });
    }
  }
  const r = raw.ratchets;
  let ratchets = d.ratchets;
  if (r !== undefined) {
    if (!isPlainObject(r)) {
      rejections.push({
        path: "checks.ratchets",
        message: "Expected object",
        code: "invalid-object",
      });
    } else {
      ratchets = {
        maxInlineRunLines:
          readOptInt(
            r,
            "maxInlineRunLines",
            "checks.ratchets",
            rejections,
            1,
          ) ?? d.ratchets.maxInlineRunLines,
        maxInlineScriptLines:
          readOptInt(
            r,
            "maxInlineScriptLines",
            "checks.ratchets",
            rejections,
            1,
          ) ?? d.ratchets.maxInlineScriptLines,
        maxParams:
          readOptInt(r, "maxParams", "checks.ratchets", rejections, 1) ??
          d.ratchets.maxParams,
        bidiUnicode: parseRatchetModeVal(
          r,
          "bidiUnicode",
          d.ratchets.bidiUnicode,
          rejections,
        ),
        bidiUnicodeExclude:
          readOptStrArr(
            r,
            "bidiUnicodeExclude",
            "checks.ratchets",
            rejections,
          ) ?? d.ratchets.bidiUnicodeExclude,
        noDeepParentTraversal: parseRatchetModeVal(
          r,
          "noDeepParentTraversal",
          d.ratchets.noDeepParentTraversal,
          rejections,
        ),
        cantFailTests: parseRatchetModeVal(
          r,
          "cantFailTests",
          d.ratchets.cantFailTests,
          rejections,
        ),
        contextBudgetsKb: d.ratchets.contextBudgetsKb,
      };
    }
  }
  const affectedTestCommand = readOptStr(
    raw,
    "affectedTestCommand",
    "checks",
    rejections,
  );
  return {
    languages,
    tools,
    ...(affectedTestCommand === undefined ? {} : { affectedTestCommand }),
    ratchets,
  };
}
