import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { parseAgentStream } from "../stream-parser.ts";
import type { ExecutionMiddleware, SchemaValidateFn } from "./types.ts";

interface AjvInstanceLike {
  addFormat?: ((name: string, validator: RegExp) => void) | undefined;
  compile: (schema: Readonly<Record<string, unknown>>) => {
    (data: unknown): boolean;
    errors?: readonly { readonly instancePath?: string; readonly message?: string }[] | null;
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
  ajv.addFormat("uuid", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu);
}

function resolveExternalDepsAnchor(depsDir: string): string {
  const normalized = path.resolve(depsDir);
  const baseDir =
    path.basename(normalized) === "node_modules" ? path.dirname(normalized) : normalized;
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
        const depsRequire = createRequire(pathToFileURL(resolveExternalDepsAnchor(depsDir)).href);
        return depsRequire(specifier);
      }
      throw primaryError;
    }
  }
}

async function loadDefaultExport<T extends object>(specifier: string): Promise<T | undefined> {
  const loaded = (await loadNodeModule(specifier)) as T | { default?: T };
  return typeof loaded === "function" ? loaded : (loaded as { default?: T }).default;
}

type AjvConstructor = new (opts: Record<string, unknown>) => AjvInstanceLike;

async function createDefaultSchemaValidator(): Promise<SchemaValidateFn> {
  const Ajv2020Ctor = await loadDefaultExport<AjvConstructor>("ajv/dist/2020.js");
  const AjvLegacyCtor = await loadDefaultExport<AjvConstructor>("ajv");
  if (Ajv2020Ctor === undefined || AjvLegacyCtor === undefined) {
    throw new Error("Ajv module constructors unavailable");
  }

  const addFormatsFn = await loadDefaultExport<(instance: unknown) => void>("ajv-formats").catch(
    () => undefined,
  );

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
    const schemaDialect = typeof schema.$schema === "string" ? schema.$schema : "";
    const instance = schemaDialect.includes("draft-07") ? ajvDraft07 : ajv2020;
    const validate = instance.compile(schema);
    const valid = Boolean(validate(data));
    const errors = (validate.errors ?? []).map((entry) => {
      const loc =
        entry.instancePath !== undefined && entry.instancePath !== "" ? entry.instancePath : "/";
      return `${loc} ${entry.message ?? "validation failed"}`;
    });
    return Object.freeze({ valid, errors: Object.freeze(errors) });
  };
}

export const withStructuredOutputValidator: ExecutionMiddleware = async (ctx, next) => {
  await next();

  const stdout = ctx.transportResponse?.stdout ?? "";
  const stdoutCut = ctx.transportResponse?.outputCut === "stdout";
  const parsed = parseAgentStream(stdout, stdoutCut, {
    driver: ctx.driver,
    harness: ctx.harness,
    resultKept: ctx.transportResponse?.resultKept,
  });
  ctx.parsedStream = parsed;
  if (ctx.policyViolations.length > 0) return;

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

  const candidateOutput =
    ctx.driver?.normalizeStructuredOutput === undefined
      ? parsed.structuredOutput
      : ctx.driver.normalizeStructuredOutput(parsed.structuredOutput, ctx.jsonSchema);

  const validator = ctx.validateSchema ?? (await createDefaultSchemaValidator());
  const verdict = await validator(ctx.jsonSchema, candidateOutput);
  if (verdict.valid) {
    ctx.validatedStructuredOutput = candidateOutput;
    return;
  }
  if (!executionSucceeded) {
    return;
  }
  const detail = verdict.errors.length > 0 ? verdict.errors.join("; ") : "schema mismatch";
  ctx.schemaValidationError = `Structured output failed JSON Schema validation: ${detail}`;
};
