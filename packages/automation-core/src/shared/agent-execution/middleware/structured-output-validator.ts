/**
 * Step 6 middleware: parses scrubbed stream output across all 5 harnesses and runs mandatory
 * Ajv JSON Schema validation (Draft 2020-12 and Draft-07) whenever `jsonSchema` is configured.
 */

import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseAgentStream } from "../stream-parser.ts";
import type { ExecutionMiddleware, SchemaValidateFn } from "./types.ts";

interface AjvInstanceLike {
  addFormat?: ((name: string, validator: RegExp) => void) | undefined;
  compile: (schema: Readonly<Record<string, unknown>>) => {
    (data: unknown): boolean;
    errors?:
      | readonly { readonly instancePath?: string; readonly message?: string }[]
      | null;
  };
}

function attachFallbackFormats(ajv: AjvInstanceLike): void {
  if (ajv.addFormat === undefined) {
    return;
  }
  ajv.addFormat("uri", /^https?:\/\/\S+$/u);
  ajv.addFormat("date-time", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/u);
  ajv.addFormat("date", /^\d{4}-\d{2}-\d{2}$/u);
  ajv.addFormat("email", /^[^\s@]+@[^\s@]+\.[^\s@]+$/u);
  ajv.addFormat(
    "uuid",
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu,
  );
}

function resolveExternalDepsAnchor(depsDir: string): string {
  const normalized = path.resolve(depsDir);
  const baseDir =
    path.basename(normalized) === "node_modules"
      ? path.dirname(normalized)
      : normalized;
  return path.join(baseDir, "_anchor.cjs");
}

async function loadNodeModule(specifier: string): Promise<unknown> {
  try {
    return await import(specifier);
  } catch (primaryError) {
    const localRequire = createRequire(import.meta.url);
    try {
      return localRequire(specifier);
    } catch {
      const depsDir = process.env.AUTOMATION_CORE_DEPS_DIR?.trim();
      if (depsDir) {
        const depsRequire = createRequire(
          pathToFileURL(resolveExternalDepsAnchor(depsDir)).href,
        );
        return depsRequire(specifier);
      }
      throw primaryError;
    }
  }
}

async function createDefaultSchemaValidator(): Promise<SchemaValidateFn> {
  const ajv2020Module = (await loadNodeModule("ajv/dist/2020.js")) as
    | { default?: new (opts: Record<string, unknown>) => AjvInstanceLike }
    | (new (
        opts: Record<string, unknown>,
      ) => AjvInstanceLike);
  const ajvLegacyModule = (await loadNodeModule("ajv")) as
    | { default?: new (opts: Record<string, unknown>) => AjvInstanceLike }
    | (new (
        opts: Record<string, unknown>,
      ) => AjvInstanceLike);

  const Ajv2020Ctor =
    typeof ajv2020Module === "function" ? ajv2020Module : ajv2020Module.default;
  const AjvLegacyCtor =
    typeof ajvLegacyModule === "function"
      ? ajvLegacyModule
      : ajvLegacyModule.default;

  if (Ajv2020Ctor === undefined || AjvLegacyCtor === undefined) {
    throw new Error("Ajv module constructors unavailable");
  }

  let addFormatsFn: ((instance: unknown) => void) | undefined;
  try {
    const formatsMod = (await loadNodeModule("ajv-formats")) as
      | ((instance: unknown) => void)
      | { default?: (instance: unknown) => void };
    addFormatsFn =
      typeof formatsMod === "function" ? formatsMod : formatsMod.default;
  } catch {
    addFormatsFn = undefined;
  }

  const ajv2020 = new Ajv2020Ctor({ allErrors: true, strict: false });
  const ajvDraft07 = new AjvLegacyCtor({ allErrors: true, strict: false });
  for (const instance of [ajv2020, ajvDraft07]) {
    if (addFormatsFn === undefined) {
      attachFallbackFormats(instance);
    } else {
      addFormatsFn(instance);
    }
  }

  return (schema, data) => {
    const schemaDialect =
      typeof schema.$schema === "string" ? schema.$schema : "";
    const instance = schemaDialect.includes("draft-07") ? ajvDraft07 : ajv2020;
    const validate = instance.compile(schema);
    const valid = Boolean(validate(data));
    const errors = (validate.errors ?? []).map((entry) => {
      const loc =
        entry.instancePath !== undefined && entry.instancePath !== ""
          ? entry.instancePath
          : "/";
      return `${loc} ${entry.message ?? "validation failed"}`;
    });
    return Object.freeze({ valid, errors: Object.freeze(errors) });
  };
}

export const withStructuredOutputValidator: ExecutionMiddleware = async (
  ctx,
  next,
) => {
  await next();

  const stdout = ctx.transportResponse?.stdout ?? "";
  const parsed = parseAgentStream(
    stdout,
    ctx.prepared.harness,
    ctx.transportResponse?.outputCut === "stdout",
  );
  ctx.parsedStream = parsed;

  if (ctx.jsonSchema === undefined) {
    ctx.validatedStructuredOutput = parsed.structuredOutput;
    return;
  }

  const executionSucceeded =
    ctx.transportResponse !== undefined &&
    ctx.transportResponse.exitCode === 0 &&
    !ctx.transportResponse.timedOut;

  if (parsed.structuredOutput === undefined) {
    if (executionSucceeded) {
      ctx.schemaValidationError =
        "Agent completed without producing structured JSON output matching the stage schema";
    }
    return;
  }

  const validator =
    ctx.validateSchema ?? (await createDefaultSchemaValidator());
  const verdict = await validator(ctx.jsonSchema, parsed.structuredOutput);
  if (verdict.valid) {
    ctx.validatedStructuredOutput = parsed.structuredOutput;
    return;
  }
  if (!executionSucceeded) {
    return;
  }
  const detail =
    verdict.errors.length > 0 ? verdict.errors.join("; ") : "schema mismatch";
  ctx.schemaValidationError = `Structured output failed JSON Schema validation: ${detail}`;
};
