import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { parseAutomationConfig } from "#automation-core/config";

import callerBreaks from "./caller-breaks.cjs";

const PUBLISHED = "https://raw.githubusercontent.com/melodic-software/ci-workflows/main/";
const READER = ".github/capabilities/ci-tools/validate-automation-schema.ts";
const SETTINGS = ["automation.json", ".github/automation.json"];

interface SchemaReader {
  readonly validateRepoAutomationSchema: (options: {
    readonly rootDir: string;
    readonly automationPath: string;
    readonly fetchImpl: (url: string) => Promise<Response>;
  }) => Promise<{ readonly ok: boolean; readonly errors: readonly string[] }>;
}

interface Caller {
  readonly name: string;
  readonly directory: string;
}

function servingFrom(root: string): (url: string) => Promise<Response> {
  return async (url) => {
    const file = path.join(root, url.slice(PUBLISHED.length));
    return url.startsWith(PUBLISHED) && existsSync(file)
      ? new Response(readFileSync(file))
      : new Response(null, { status: 404 });
  };
}

function loaderProblems(jsonText: string, sourcePath: string): string[] {
  const outcome = parseAutomationConfig({ jsonText, sourcePath });
  return outcome.ok
    ? []
    : outcome.rejections.map((rejection) => `${rejection.path}: ${rejection.message}`);
}

export async function settingsFindings(input: {
  readonly callers: readonly Caller[];
  readonly root: string;
  readonly standards: string;
}): Promise<{ readonly checked: readonly string[]; readonly findings: readonly string[] }> {
  const reader = (await import(
    pathToFileURL(path.join(input.standards, READER)).href
  )) as SchemaReader;
  const fetchImpl = servingFrom(input.root);
  const checked: string[] = [];
  const findings: string[] = [];
  for (const { name, directory } of input.callers) {
    for (const file of SETTINGS) {
      const automationPath = path.join(directory, file);
      if (existsSync(automationPath)) {
        const jsonText = readFileSync(automationPath, "utf8");
        const schemaErrors = isJson(jsonText)
          ? (
              await reader.validateRepoAutomationSchema({
                rootDir: input.standards,
                automationPath,
                fetchImpl,
              })
            ).errors
          : [];
        const problems = [...schemaErrors, ...loaderProblems(jsonText, file)];
        checked.push(`${name} ${file}`);
        findings.push(...problems.map((problem) => `${name} ${file}: ${problem}`));
      }
    }
  }
  return { checked, findings };
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function annotate(message: string): void {
  process.stdout.write(`::error title=Caller settings::${message.replaceAll(/\s+/gu, " ")}\n`);
}

async function main(standards: string, repository: string): Promise<number> {
  const clones = mkdtempSync(path.join(os.tmpdir(), "caller-settings-"));
  try {
    const callers = callerBreaks
      .publicRepositories(repository.split("/")[0])
      .map((entry: { readonly full_name: string }) => entry.full_name)
      .filter((name: string) => name !== repository)
      .map((name: string) => ({ name, directory: callerBreaks.cloneCaller(name, clones) }));
    const { checked, findings } = await settingsFindings({
      callers,
      root: process.cwd(),
      standards,
    });
    findings.forEach(annotate);
    if (checked.length === 0) annotate("no public repository has an automation.json to check");
    process.stdout.write(`Checked ${checked.length}: ${checked.join(", ")}\n`);
    return checked.length > 0 && findings.length === 0 ? 0 : 1;
  } catch (error) {
    annotate(
      `the schema of this change could not be used by ${READER} of melodic-software/standards, or a caller could not be read: ${(error as Error).message}`,
    );
    return 1;
  } finally {
    rmSync(clones, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [standards = "", repository = ""] = process.argv.slice(2);
  process.exitCode = await main(standards, repository);
}
