import assert from "node:assert/strict";
import test from "node:test";

import { tokenizeSourceForClones } from "../src/capabilities/code-tidying/clone-tokenizer.ts";
import { splitUnifiedDiffByFile } from "../src/capabilities/diff-partitioning/diff-parser.ts";
import { parseCodexReviewStateFromBody } from "../src/capabilities/pull-request-review/codex-comment-parser.ts";
import { evaluateFunctionParams } from "../src/capabilities/repository-checks/param-scanner.ts";
import { parseVultureTextFindings } from "../src/capabilities/repository-checks/static-analysis-parsers.ts";
import {
  parseTombiGithubFindings,
  parseTyConciseFindings,
  parseYamllintParsableFindings,
} from "../src/capabilities/repository-checks/static-analysis-parsers-extra.ts";
import {
  evaluateEnvScripts,
  evaluateIfFormatPacking,
  evaluateWorkflowIfComplexity,
} from "../src/capabilities/repository-checks/workflow-ast-scanner.ts";
import { evaluateWorkflowComments } from "../src/capabilities/repository-checks/workflow-comment-scanner.ts";
import { parseJsonFromMarkdownText } from "../src/shared/agent-execution/stream-state.ts";
import { parseIssueBodySections } from "../src/shared/presentation/issue-body.ts";
import { parsePrTemplateSections } from "../src/shared/presentation/pr-template.ts";
import {
  stripCodeFences,
  stripHtmlComments,
} from "../src/shared/presentation/sanitizer.ts";
import { parseNextLink } from "../src/shared/runtime/pagination.ts";
import { parseScopeKnowledgeBase } from "../src/shared/runtime/scope-filter.ts";

const LINEAR_BUDGET_MS = 1000;

function assertLinear(label: string, fn: () => void): void {
  fn();
  const started = performance.now();
  fn();
  const elapsedMs = performance.now() - started;
  assert.ok(
    elapsedMs < LINEAR_BUDGET_MS,
    `${label} exceeded ${LINEAR_BUDGET_MS}ms linear budget (${elapsedMs.toFixed(2)}ms)`,
  );
}

test("automation-core scanners stay linear on adversarial CodeQL ReDoS witnesses", () => {
  assertLinear("clone-tokenizer", () => {
    tokenizeSourceForClones(`/*${"a/*".repeat(10_000)}`);
  });

  assertLinear("diff-parser", () => {
    splitUnifiedDiffByFile(
      `diff --git a/x b/x\n+++ b/x${"\t".repeat(10_000)}\n`,
    );
  });

  assertLinear("codex-comment-parser", () => {
    const res = parseCodexReviewStateFromBody(
      `<!--codex-review-state:v1\t${"<!--codex-review-state:v1\ta".repeat(5_000)}`,
    );
    assert.equal(res.found, false);
  });

  assertLinear("param-scanner", () => {
    evaluateFunctionParams([
      { path: "a.ts", content: `function${"\t".repeat(20_000)}!` },
    ]);
  });

  assertLinear("static-analysis-parsers", () => {
    parseTyConciseFindings(
      `a:0:0:\terror[${"\\:0:0:\terror[\\".repeat(5_000)}`,
    );
    parseYamllintParsableFindings(
      `a:0:0:\t[error]\ta\t(${"(\t((".repeat(5_000)}`,
    );
    parseTombiGithubFindings(
      `::error file=a.toml,line=1,title=tombi\t(${"title=tombi\t((".repeat(5_000)}::msg`,
    );
    parseVultureTextFindings(`a:0:\t${"\t\t".repeat(10_000)}`);
  });

  assertLinear("workflow-ast-scanner", () => {
    evaluateEnvScripts([
      {
        path: ".github/workflows/ci.yml",
        content: `env:\n  SCRIPT: |\n    if${"\t".repeat(10_000)}!\n`,
      },
    ]);
    evaluateWorkflowIfComplexity(
      [
        {
          path: ".github/workflows/ci.yml",
          content: `if:${"\t".repeat(10_000)}\nrun: ${"${{{{a".repeat(5_000)}\nvalue: ${"${{{{a".repeat(5_000)}\n`,
        },
      ],
      2,
    );
    evaluateIfFormatPacking(
      [
        {
          path: ".github/workflows/ci.yml",
          content: `if: ${"format('".repeat(5_000)}\nif: format('${"{0}".repeat(5_000)}')\n`,
        },
      ],
      "error",
    );
  });

  assertLinear("workflow-comment-scanner", () => {
    evaluateWorkflowComments(
      [
        {
          path: ".github/workflows/ci.yml",
          content: `uses: a/b@${"a".repeat(40)} # v1${".0".repeat(5_000)}!\n`,
        },
      ],
      "error",
    );
  });

  assertLinear("sanitizer", () => {
    stripHtmlComments("<!--".repeat(10_000));
    stripCodeFences("```\n".repeat(10_000));
  });

  assertLinear("stream-state", () => {
    assert.equal(
      parseJsonFromMarkdownText(`\`\`\`${"\t".repeat(20_000)}`),
      undefined,
    );
  });

  assertLinear("pagination", () => {
    assert.equal(parseNextLink(`<${"<=".repeat(10_000)}`), null);
  });

  assertLinear("scope-filter", () => {
    parseScopeKnowledgeBase(
      `#\t${"\t".repeat(10_000)}\n##\t${"\t".repeat(10_000)}\nkeywords:${"\t".repeat(10_000)}\n`,
    );
  });

  assertLinear("issue-body-and-pr-template", () => {
    const tabLine = `##\t${"\t\t".repeat(10_000)}`;
    assert.deepEqual(parseIssueBodySections(`${tabLine}\nbody\n`), {});
    assert.equal(parsePrTemplateSections(`${tabLine}\nbody\n`).size, 0);
  });
});
