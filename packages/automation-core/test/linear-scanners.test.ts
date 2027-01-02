import assert from "node:assert/strict";
import test from "node:test";

import { tokenizeSourceForClones } from "../src/capabilities/code-tidying/clone-tokenizer.ts";
import { splitUnifiedDiffByFile } from "../src/capabilities/diff-partitioning/diff-parser.ts";
import { parseCodexReviewStateFromBody } from "../src/capabilities/pull-request-review/codex-comment-parser.ts";
import {
  parseTombiGithubFindings,
  parseTyConciseFindings,
  parseYamllintParsableFindings,
} from "../src/capabilities/repository-checks/index.ts";
import { parseJsonFromMarkdownText } from "../src/shared/agent-execution/stream-state.ts";
import { parseIssueBodySections } from "../src/shared/presentation/issue-body.ts";
import { completePrText } from "../src/shared/presentation/pr-template.ts";
import { visibleText } from "../src/shared/presentation/sanitizer.ts";
import { parseNextLink } from "../src/shared/runtime/pagination.ts";
import { parseScopeKnowledgeBase } from "../src/shared/runtime/scope-filter.ts";
import { parseIssueTextNames, TEXT_NAMES_FROM_IDS } from "../src/shared/text-rules/text-rules.ts";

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

test("automation-core scanners stay linear on adversarial ReDoS witnesses", () => {
  assertLinear("clone-tokenizer", () => {
    tokenizeSourceForClones(`/*${"a/*".repeat(10_000)}`);
  });

  assertLinear("diff-parser", () => {
    splitUnifiedDiffByFile(`diff --git a/x b/x\n+++ b/x${"\t".repeat(10_000)}\n`);
  });

  assertLinear("codex-comment-parser", () => {
    const res = parseCodexReviewStateFromBody(
      `<!--codex-review-state:v1\t${"<!--codex-review-state:v1\ta".repeat(5_000)}`,
    );
    assert.equal(res.found, false);
  });

  assertLinear("static-analysis-parsers", () => {
    parseTyConciseFindings(`a:0:0:\terror[${"\\:0:0:\terror[\\".repeat(5_000)}`);
    parseYamllintParsableFindings(`a:0:0:\t[error]\ta\t(${"(\t((".repeat(5_000)}`);
    parseTombiGithubFindings(
      `::error file=a.toml,line=1,title=tombi\t(${"title=tombi\t((".repeat(5_000)}::msg`,
    );
  });

  assertLinear("sanitizer", () => {
    visibleText("<!--".repeat(10_000));
    visibleText("<!---->".repeat(10_000));
    visibleText("`".repeat(20_000));
    visibleText(Array.from({ length: 200 }, (_, index) => "`".repeat(index + 1)).join("a"));
    visibleText("> ".repeat(10_000) + "\n".repeat(10_000));
    visibleText("- ".repeat(11_000) + "\n".repeat(43_000));
    visibleText("- ```\n".repeat(10_000));
    visibleText("-\t".repeat(20_000));
    visibleText("<div>\n\n".repeat(10_000));
    visibleText("<pre><!--\n".repeat(10_000));
    visibleText("<div>\n```a\n\n".repeat(10_000));
    visibleText(`<a${" a".repeat(20_000)}`);
    visibleText(`<a${" ".repeat(20_000)}`);
    visibleText(`<a a=${"a".repeat(20_000)}`);
  });

  assertLinear("stream-state", () => {
    assert.equal(parseJsonFromMarkdownText(`\`\`\`${"\t".repeat(20_000)}`), undefined);
  });

  assertLinear("pagination", () => {
    assert.equal(parseNextLink(`<${"<=".repeat(10_000)}`), null);
  });

  assertLinear("scope-filter", () => {
    parseScopeKnowledgeBase(
      `#\t${"\t".repeat(10_000)}\n##\t${"\t".repeat(10_000)}\nkeywords:${"\t".repeat(10_000)}\n`,
    );
  });

  assertLinear("issue-body", () => {
    const tabLine = `##\t${"\t\t".repeat(10_000)}`;
    assert.deepEqual(parseIssueBodySections(`${tabLine}\nbody\n`), {});
  });

  assertLinear("linkage lines", () => {
    for (const line of [
      "No related issue ".concat(".a".repeat(30_000)),
      "no linked issue ".repeat(5_000),
    ]) {
      completePrText(line, { summary: "" }, TEXT_NAMES_FROM_IDS);
    }
  });

  assertLinear("text-rules", () => {
    const heading = `${"!".repeat(100_000)}\n`;
    assert.throws(
      () => parseIssueTextNames({ sections: { summary: { heading } } }),
      /no one-line text/u,
    );
  });
});
