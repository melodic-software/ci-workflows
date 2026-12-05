import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_PR_TEMPLATE_MARKDOWN,
  DEFAULT_PR_TEMPLATE_SECTIONS,
  normalizePrBody,
  PR_TEMPLATE_CANDIDATE_PATHS,
  parsePrTemplateSections,
  resolvePrTemplateMarkdown,
  stripMarkdownCommentsAndFences,
} from "./pr-template.ts";

test("parsePrTemplateSections strips HTML comments and fenced code blocks and deduplicates headings", () => {
  const template = [
    "Closes #",
    "",
    "<!--",
    "## Commented Heading",
    "Should never be parsed as required.",
    "-->",
    "",
    "## Summary",
    "",
    "<!-- inline comment -->",
    "",
    "```markdown",
    "## Heading Inside Backtick Fence",
    "```",
    "",
    "## Fix ##",
    "",
    "~~~md",
    "## Heading Inside Tilde Fence",
    "~~~",
    "",
    "### Subsection Ignored",
    "",
    "## Verification",
    "",
    "## summary",
    "",
    "## Related",
    "",
    "<!--",
    "## Loosened checks",
    "## Follow-ups",
    "-->",
  ].join("\n");

  assert.deepEqual(parsePrTemplateSections(template), [
    "Summary",
    "Fix",
    "Verification",
    "Related",
  ]);
});

test("parsePrTemplateSections handles custom headings with regex metacharacters and inline comments", () => {
  const template = [
    "## Context & Scope (v2+)",
    "<!-- ignore -->## Testing / QA",
    "## Security [Review] <!-- trailing -->",
  ].join("\n");

  assert.deepEqual(parsePrTemplateSections(template), [
    "Context & Scope (v2+)",
    "Testing / QA",
    "Security [Review]",
  ]);
});

test("parsePrTemplateSections ignores backticks that do not open comments and unclosed comments", () => {
  const template = [
    "## Intro",
    "Use `<!-- not a comment` inline.",
    "## Body",
    "<!-- unclosed comment to EOF",
    "## Hidden After Unclosed",
  ].join("\n");

  assert.deepEqual(parsePrTemplateSections(template), ["Intro", "Body"]);
  assert.equal(parsePrTemplateSections("").length, 0);
  assert.equal(parsePrTemplateSections("No headings at all\n").length, 0);
  assert.equal(parsePrTemplateSections(null).length, 0);
  assert.equal(parsePrTemplateSections(undefined).length, 0);
});

test("resolvePrTemplateMarkdown follows repo -> org -> default fallback order", () => {
  assert.equal(
    PR_TEMPLATE_CANDIDATE_PATHS[0],
    ".github/PULL_REQUEST_TEMPLATE.md",
  );
  assert.doesNotMatch(DEFAULT_PR_TEMPLATE_MARKDOWN, /—/u);

  const fromRepo = resolvePrTemplateMarkdown({
    repoTemplate: "## Motivation\n\n## Changes\n",
    orgTemplate: "## Summary\n\n## Related\n",
  });
  assert.equal(fromRepo.source, "repo");
  assert.deepEqual(fromRepo.requiredSections, ["Motivation", "Changes"]);

  const fromOrgWhenRepoEmpty = resolvePrTemplateMarkdown({
    repoTemplate: "<!-- only comments -->\n",
    orgTemplate: "## Overview\n\n## Evidence\n",
  });
  assert.equal(fromOrgWhenRepoEmpty.source, "org");
  assert.deepEqual(fromOrgWhenRepoEmpty.requiredSections, [
    "Overview",
    "Evidence",
  ]);

  const fallback = resolvePrTemplateMarkdown({
    repoTemplate: null,
    orgTemplate: "no headings here",
  });
  assert.equal(fallback.source, "default");
  assert.deepEqual(fallback.requiredSections, DEFAULT_PR_TEMPLATE_SECTIONS);
  assert.equal(fallback.markdown, DEFAULT_PR_TEMPLATE_MARKDOWN);
});

test("normalizePrBody enforces arbitrary resolved required sections and preserves Closes #N", () => {
  const customSections = ["Overview", "Testing (unit + e2e)", "Rollout"];
  const normalized = normalizePrBody({
    body: "#42 fixed the parser crash.",
    requiredSections: customSections,
    summary: "Fixes parser crash",
    issueNumber: 42,
  });

  assert.match(normalized, /^Closes #42\n\n## Overview$/mu);
  assert.match(normalized, /Issue #42 fixed the parser crash\./u);
  assert.match(normalized, /^## Testing \(unit \+ e2e\)$/mu);
  assert.match(normalized, /^## Rollout$/mu);
  assert.doesNotMatch(normalized, /^#42/mu);

  const alreadyConforming = [
    "## Summary",
    "",
    "Fixes race.",
    "",
    "## Fix",
    "",
    "Added lock.",
    "",
    "## Verification",
    "",
    "`node --test` green.",
    "",
    "## Related",
    "",
    "Closes #42",
  ].join("\n");
  assert.equal(
    normalizePrBody({
      body: alreadyConforming,
      requiredSections: DEFAULT_PR_TEMPLATE_SECTIONS,
      summary: "Fixes race",
      issueNumber: "42",
    }),
    `${alreadyConforming}\n`,
  );

  const maskedClosing = normalizePrBody({
    body: "## Summary\n\nAdds jitter (`Closes #42`).\n\n## Fix\n\nUpdated backoff.\n\n## Verification\n\nTests pass.\n\n## Related\n",
    requiredSections: DEFAULT_PR_TEMPLATE_SECTIONS,
    summary: "Adds jitter",
    issueNumber: "42",
  });
  assert.match(maskedClosing, /^## Related\n\nCloses #42$/mu);
});

test("stripMarkdownCommentsAndFences respects longer fence lengths", () => {
  const md = [
    "````markdown",
    "```",
    "## Still Inside Four-Tick Fence",
    "```",
    "````",
    "## Real Heading",
  ].join("\n");
  assert.deepEqual(parsePrTemplateSections(md), ["Real Heading"]);
  assert.doesNotMatch(
    stripMarkdownCommentsAndFences(md),
    /Still Inside Four-Tick Fence/u,
  );
});
