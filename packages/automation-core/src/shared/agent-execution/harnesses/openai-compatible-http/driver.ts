/**
 * Zone 2 OpenAI-compatible HTTPS driver (Ollama, vLLM, OpenAI API, local compatible endpoints)
 * with uniform `0700` isolated `$HOME`, SSRF validation, and native `response_format` JSON schema.
 */

import { validateOtlpEndpoint } from "#shared/telemetry/index.ts";
import {
  assertAllowedEffectsMatched,
  assertOutsideReadRestrictionSupported,
} from "../../capabilities.ts";
import {
  buildStageDiscloseLimits,
  formatLimitsNotice,
} from "../../limits-notice.ts";
import {
  buildIsolatedDriverEnv,
  createIsolatedHomeLayout,
} from "../isolated-home.ts";
import { buildHarnessManifestSubset } from "../manifest-subset.ts";
import type {
  HarnessDriver,
  PreparedHarnessInvocation,
  PrepareHarnessInput,
} from "../types.ts";

const DEFAULT_OPENAI_COMPATIBLE_URL =
  "https://api.openai.com/v1/chat/completions";

export const openaiCompatibleHttpDriver: HarnessDriver = Object.freeze({
  id: "openai-compatible-http" as const,
  supportsNativeOutputSchema: true,
  defaultEnvVar: "OPENAI_API_KEY",
  ownedConfigKeys: Object.freeze(["endpointUrl", "responseFormat"]),

  prepareInvocation(input: PrepareHarnessInput): PreparedHarnessInvocation {
    const { invocation } = input;
    const allowedEffects = input.allowedEffects ?? ["read-only"];
    assertAllowedEffectsMatched(invocation, allowedEffects);
    assertOutsideReadRestrictionSupported(invocation, "openai-compatible-http");

    const layout = createIsolatedHomeLayout(input.tempRootDir);
    const stage = invocation.stage ?? "execution";
    const subset = buildHarnessManifestSubset({
      harness: "openai-compatible-http",
      stage,
      model: invocation.model,
      maxTurns: invocation.maxTurns,
      allowedTools: [],
      allowedEffects,
      hasOutputSchema: input.jsonSchema !== undefined,
    });
    layout.writeFile("home/manifest.json", JSON.stringify(subset, null, 2));

    const endpointUrl =
      input.endpointUrl?.trim() || DEFAULT_OPENAI_COMPATIBLE_URL;
    validateOtlpEndpoint(endpointUrl, {
      allowInsecureLocalHttp: input.allowInsecureLocalHttp,
    });

    const headers: Record<string, string> = {
      "content-type": "application/json",
      traceparent: invocation.traceparent,
    };
    if (
      invocation.credential.authMode !== "self-hosted-none" &&
      invocation.credential.value !== ""
    ) {
      headers.authorization = invocation.credential.value.startsWith("Bearer ")
        ? invocation.credential.value
        : `Bearer ${invocation.credential.value}`;
    }
    if (invocation.credential.headers !== undefined) {
      for (const [k, v] of Object.entries(invocation.credential.headers)) {
        headers[k] = v;
      }
    }

    const discloseLimits = buildStageDiscloseLimits({
      stage,
      maxTurns: false,
      timeoutMs: input.timeoutMs,
      startedAtMs: input.startedAtMs,
    });
    const promptWithLimits =
      input.promptText +
      formatLimitsNotice(discloseLimits, invocation.maxTurns, { stage });

    const requestBody: Record<string, unknown> = {
      model: invocation.model,
      messages: [{ role: "user", content: promptWithLimits }],
      ...(input.jsonSchema !== undefined
        ? {
            response_format: {
              type: "json_schema",
              json_schema: {
                name: "automation_output",
                strict: true,
                schema: input.jsonSchema,
              },
            },
          }
        : {}),
    };

    const env = buildIsolatedDriverEnv({
      baseEnv: input.baseEnv,
      layout,
      invocation,
    });

    return Object.freeze({
      harness: "openai-compatible-http" as const,
      transportKind: "http" as const,
      endpointUrl,
      headers: Object.freeze(headers),
      allowInsecureLocalHttp: input.allowInsecureLocalHttp,
      stdinText: JSON.stringify(requestBody),
      cwd: invocation.workingDir,
      env,
      isolatedHomeDir: layout.homeDir,
      settingsFiles: Object.freeze([...layout.createdFiles]),
      supportsNativeOutputSchema: true,
      discloseLimits,
      cleanup: () => layout.cleanup(),
    });
  },
});
