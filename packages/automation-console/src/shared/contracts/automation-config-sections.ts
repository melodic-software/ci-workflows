/**
 * Policy, pipeline, reviewer, and capability section parsers for `automation.json`.
 * Zero Node builtins, zero I/O.
 */

import { DEFAULT_AUTOMATION_CONFIG } from "./automation-config-defaults.ts";
import {
  type CapabilityGrantPolicy,
  isPlainObject,
  type PipelineExecutionMode,
  type Rejection,
  readOptBool,
  readOptEnum,
  readOptInt,
  readOptStr,
  readOptStrArr,
} from "./automation-config-types.ts";
import { ALLOWED_EFFECTS, type AllowedEffect } from "./domain-values.ts";

const EXEC_MODES: readonly PipelineExecutionMode[] = ["parallel", "sync"];
const TRUSTED_BOT_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}(?:\[bot\])?$/u;

export function parseSimpleSections(
  root: Readonly<Record<string, unknown>>,
  rejections: Rejection[],
) {
  const dAdm = DEFAULT_AUTOMATION_CONFIG.workAdmission;
  let workAdmission = dAdm;
  if (root.workAdmission !== undefined) {
    if (!isPlainObject(root.workAdmission)) {
      rejections.push({
        path: "workAdmission",
        message: "Expected object",
        code: "invalid-object",
      });
    } else {
      const lowWater =
        readOptInt(
          root.workAdmission,
          "lowWater",
          "workAdmission",
          rejections,
          0,
        ) ?? dAdm.lowWater;
      const highWater =
        readOptInt(
          root.workAdmission,
          "highWater",
          "workAdmission",
          rejections,
          1,
        ) ?? dAdm.highWater;
      if (highWater < lowWater) {
        rejections.push({
          path: "workAdmission.highWater",
          message: "highWater < lowWater",
          code: "invalid-watermarks",
        });
      }
      workAdmission = {
        enabled:
          readOptBool(
            root.workAdmission,
            "enabled",
            "workAdmission",
            rejections,
          ) ?? dAdm.enabled,
        lowWater,
        highWater,
        bypassTags:
          readOptStrArr(
            root.workAdmission,
            "bypassTags",
            "workAdmission",
            rejections,
          ) ?? dAdm.bypassTags,
        scopeMemoryPaths:
          readOptStrArr(
            root.workAdmission,
            "scopeMemoryPaths",
            "workAdmission",
            rejections,
          ) ?? dAdm.scopeMemoryPaths,
      };
    }
  }

  const dPipe = DEFAULT_AUTOMATION_CONFIG.pipeline;
  let pipeline = dPipe;
  if (root.pipeline !== undefined) {
    if (!isPlainObject(root.pipeline)) {
      rejections.push({
        path: "pipeline",
        message: "Expected object",
        code: "invalid-object",
      });
    } else {
      pipeline = {
        executionMode:
          readOptEnum(
            readOptStr(root.pipeline, "executionMode", "pipeline", rejections),
            EXEC_MODES,
            "pipeline.executionMode",
            rejections,
          ) ?? dPipe.executionMode,
        stageOrder:
          readOptStrArr(root.pipeline, "stageOrder", "pipeline", rejections) ??
          dPipe.stageOrder,
      };
    }
  }

  const dRev = DEFAULT_AUTOMATION_CONFIG.reviewers;
  let reviewers = dRev;
  if (root.reviewers !== undefined) {
    if (!isPlainObject(root.reviewers)) {
      rejections.push({
        path: "reviewers",
        message: "Expected object",
        code: "invalid-object",
      });
    } else {
      const bots =
        readOptStrArr(root.reviewers, "trustedBots", "reviewers", rejections) ??
        dRev.trustedBots;
      for (const bot of bots) {
        if (!TRUSTED_BOT_RE.test(bot)) {
          rejections.push({
            path: "reviewers.trustedBots",
            message: `Invalid bot login "${bot}"`,
            code: "invalid-pattern",
          });
        }
      }
      reviewers = { trustedBots: bots };
    }
  }

  const capabilities: Record<string, CapabilityGrantPolicy> = {};
  if (root.capabilities !== undefined) {
    if (!isPlainObject(root.capabilities)) {
      rejections.push({
        path: "capabilities",
        message: "Expected object",
        code: "invalid-object",
      });
    } else {
      for (const [capKey, capVal] of Object.entries(root.capabilities)) {
        if (!isPlainObject(capVal)) {
          rejections.push({
            path: `capabilities.${capKey}`,
            message: "Expected object",
            code: "invalid-object",
          });
          continue;
        }
        const allowed = readOptStrArr(
          capVal,
          "allowedEffects",
          `capabilities.${capKey}`,
          rejections,
        );
        const effects = allowed
          ?.map((e) =>
            readOptEnum(
              e,
              ALLOWED_EFFECTS,
              `capabilities.${capKey}.allowedEffects`,
              rejections,
            ),
          )
          .filter((e): e is AllowedEffect => e !== undefined);
        const enabled = readOptBool(
          capVal,
          "enabled",
          `capabilities.${capKey}`,
          rejections,
        );
        capabilities[capKey] = {
          ...(enabled === undefined ? {} : { enabled }),
          ...(effects === undefined ? {} : { allowedEffects: effects }),
        };
      }
    }
  }

  return { workAdmission, pipeline, reviewers, capabilities };
}
