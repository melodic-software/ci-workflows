import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  evaluateProviderReadiness,
  formatPreviewMarker,
  formatPreviewProjectKeyMarker,
  listPreviewProviders,
  parsePreviewMarker,
  renderPreviewPrComment,
  renderUnconfiguredSummary,
  resolvePreviewProvider,
  validatePreviewInput,
  validatePreviewUrl,
} from "./index.ts";

describe("preview-deploy capability seam", () => {
  const sampleSha = "a".repeat(40);

  it("validates inputs cleanly and rejects path traversal, bad project slugs, or non-40-hex SHAs", () => {
    const ok = validatePreviewInput({
      provider: "cloudflare-pages",
      projectName: "demo-preview-app",
      buildDir: "./dist/site/",
      prNumber: "42",
      commitSha: sampleSha,
    });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.plan, {
      provider: "cloudflare-pages",
      projectName: "demo-preview-app",
      buildDir: "dist/site",
      prNumber: 42,
      commitSha: sampleSha,
      branchName: "pr-42",
    });

    assert.equal(
      validatePreviewInput({
        projectName: "demo",
        buildDir: "../outside",
        commitSha: sampleSha,
      }).ok,
      false,
    );
    assert.equal(
      validatePreviewInput({
        projectName: "demo",
        buildDir: ".",
        commitSha: sampleSha,
      }).ok,
      false,
    );
    assert.equal(
      validatePreviewInput({
        projectName: "demo",
        buildDir: "",
        commitSha: sampleSha,
      }).ok,
      false,
    );
    assert.equal(
      validatePreviewInput({
        projectName: "demo",
        buildDir: "/",
        commitSha: sampleSha,
      }).ok,
      false,
    );
    assert.equal(
      validatePreviewInput({
        projectName: "demo",
        buildDir: "///",
        commitSha: sampleSha,
      }).ok,
      false,
    );
    assert.equal(
      validatePreviewInput({
        projectName: "demo",
        buildDir: ".git/objects",
        commitSha: sampleSha,
      }).ok,
      false,
    );
    const prodBranchGuarded = validatePreviewInput({
      projectName: "demo",
      buildDir: "dist",
      branchName: "main",
      commitSha: sampleSha,
    });
    assert.equal(prodBranchGuarded.ok, true);
    assert.equal(prodBranchGuarded.plan?.branchName, "preview-main");

    assert.equal(
      validatePreviewInput({
        projectName: "demo",
        buildDir: "dist",
        branchName: "a".repeat(125),
        commitSha: sampleSha,
      }).ok,
      false,
    );
    const maxLenPrefixed = validatePreviewInput({
      projectName: "demo",
      buildDir: "dist",
      branchName: "a".repeat(120),
      commitSha: sampleSha,
    });
    assert.equal(maxLenPrefixed.ok, true);
    assert.equal(
      validatePreviewInput({
        projectName: "demo",
        buildDir: "dist",
        branchName: maxLenPrefixed.plan?.branchName,
        commitSha: sampleSha,
      }).ok,
      true,
    );
    assert.equal(
      formatPreviewProjectKeyMarker("cloudflare-pages", "demo"),
      "<!-- automation-preview-key:cloudflare-pages/demo -->",
    );
    assert.equal(
      validatePreviewInput({
        projectName: "Bad_Project!",
        buildDir: "dist",
        commitSha: sampleSha,
      }).ok,
      false,
    );
    assert.equal(
      validatePreviewInput({
        projectName: "demo",
        buildDir: "dist",
        commitSha: "not-a-sha",
      }).ok,
      false,
    );
  });

  it("resolves registered providers and reports skipped-unconfigured when secrets are absent", () => {
    assert.ok(listPreviewProviders().some((p) => p.id === "cloudflare-pages"));
    const provider = resolvePreviewProvider("cloudflare-pages");
    assert.ok(provider);
    assert.equal(resolvePreviewProvider("unknown-provider"), null);

    const unconfigured = evaluateProviderReadiness(provider, new Set(["CLOUDFLARE_ACCOUNT_ID"]));
    assert.equal(unconfigured.ready, false);
    assert.equal(unconfigured.outcome, "skipped-unconfigured");
    assert.deepEqual(unconfigured.missingCredentials, ["CLOUDFLARE_API_TOKEN"]);

    const ready = evaluateProviderReadiness(
      provider,
      new Set(["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]),
    );
    assert.equal(ready.ready, true);
    assert.equal(ready.outcome, "ready");
    assert.deepEqual(ready.missingCredentials, []);

    const summary = renderUnconfiguredSummary({
      provider: provider.id,
      missingCredentials: unconfigured.missingCredentials,
    });
    assert.match(summary, /skipped-unconfigured/u);
    assert.match(summary, /CLOUDFLARE_API_TOKEN/u);
  });

  it("validates HTTPS preview URLs against provider host suffixes and round-trips canonical markers", () => {
    const validUrl = validatePreviewUrl("https://abc123.demo-app.pages.dev/", [".pages.dev"]);
    assert.equal(validUrl.ok, true);
    assert.equal(validUrl.url, "https://abc123.demo-app.pages.dev/");

    assert.equal(validatePreviewUrl("http://abc.pages.dev", [".pages.dev"]).ok, false);
    assert.equal(validatePreviewUrl("https://user:pass@abc.pages.dev", [".pages.dev"]).ok, false);
    assert.equal(validatePreviewUrl("https://pages.dev", [".pages.dev"]).ok, false);
    assert.equal(validatePreviewUrl("https://evil.example.com", [".pages.dev"]).ok, false);

    const marker = formatPreviewMarker({
      provider: "cloudflare-pages",
      url: "https://abc123.demo-app.pages.dev/",
      sha: sampleSha,
    });
    assert.equal(
      marker,
      `<!-- automation-preview:v1 provider=cloudflare-pages url=https://abc123.demo-app.pages.dev/ sha=${sampleSha} -->`,
    );

    const comment = renderPreviewPrComment({
      provider: "cloudflare-pages",
      url: "https://abc123.demo-app.pages.dev/",
      sha: sampleSha,
      projectName: "demo-app",
      deploymentId: "dep-99",
    });
    assert.ok(comment.startsWith(marker));
    const parsed = parsePreviewMarker(comment, [".pages.dev"]);
    assert.deepEqual(parsed, {
      provider: "cloudflare-pages",
      url: "https://abc123.demo-app.pages.dev/",
      sha: sampleSha,
    });
  });
});
