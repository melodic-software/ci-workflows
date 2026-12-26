import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_PREVIEW_PROVIDER,
  DEFAULT_PRIVATE_PREVIEW_PROJECT,
  DEFAULT_PUBLIC_PREVIEW_PROJECT,
  evaluateProviderReadiness,
  formatPreviewMarker,
  formatPreviewProjectKeyMarker,
  listPreviewProviders,
  parsePreviewMarker,
  renderPreviewComment,
  renderUnconfiguredSummary,
  resolveDefaultProjectName,
  resolvePreviewAlias,
  resolvePreviewProvider,
  validatePreviewInput,
  validatePreviewUrl,
} from "./index.ts";

describe("preview-deploy capability seam", () => {
  const sampleSha = "a".repeat(40);

  it("defaults project by visibility, namespaces aliases within 63-char DNS limit, and rejects unsafe inputs", () => {
    const pub = validatePreviewInput({
      buildDir: "./dist/site/",
      targetNumber: "42",
      commitSha: sampleSha,
      repository: "acme/demo-app",
      repositoryVisibility: "public",
    });
    assert.equal(pub.ok, true);
    assert.equal(pub.plan?.provider, DEFAULT_PREVIEW_PROVIDER);
    assert.equal(pub.plan?.projectName, DEFAULT_PUBLIC_PREVIEW_PROJECT);
    assert.equal(pub.plan?.buildDir, "dist/site");
    assert.equal(pub.plan?.targetNumber, 42);
    assert.equal(pub.plan?.repositoryVisibility, "public");
    assert.match(pub.plan?.previewAlias ?? "", /^demo-app-n42-[0-9a-f]{8}$/u);

    const priv = validatePreviewInput({
      commitSha: sampleSha,
      repository: "acme/secret-app",
      repositoryVisibility: "private",
    });
    assert.equal(priv.ok, true);
    assert.equal(priv.plan?.projectName, DEFAULT_PRIVATE_PREVIEW_PROJECT);
    assert.match(priv.plan?.previewAlias ?? "", /^secret-app-aaaaaaa-[0-9a-f]{8}$/u);

    const unknownVis = validatePreviewInput({
      commitSha: sampleSha,
      repository: "acme/unknown-app",
    });
    assert.equal(unknownVis.ok, true);
    assert.equal(unknownVis.plan?.repositoryVisibility, "unknown");
    assert.equal(unknownVis.plan?.projectName, resolveDefaultProjectName("unknown"));

    const dotRepo = validatePreviewInput({
      commitSha: sampleSha,
      targetNumber: "1",
      repository: "acme/foo.bar",
    });
    const dashRepo = validatePreviewInput({
      commitSha: sampleSha,
      targetNumber: "1",
      repository: "acme/foo-bar",
    });
    const spoofAlias = validatePreviewInput({
      commitSha: sampleSha,
      previewAlias: "bar-n1",
      repository: "acme/foo",
    });
    assert.notEqual(dotRepo.plan?.previewAlias, dashRepo.plan?.previewAlias);
    assert.notEqual(dashRepo.plan?.previewAlias, spoofAlias.plan?.previewAlias);

    const digitRepoPass1 = validatePreviewInput({
      commitSha: sampleSha,
      targetNumber: "42",
      repository: "acme/3d-app",
    });
    assert.equal(digitRepoPass1.ok, true);
    assert.match(digitRepoPass1.plan?.previewAlias ?? "", /^p-3d-app-n42-[0-9a-f]{8}$/u);
    const digitRepoPass2 = validatePreviewInput({
      commitSha: sampleSha,
      targetNumber: "42",
      repository: "acme/3d-app",
      previewAlias: digitRepoPass1.plan?.previewAlias,
    });
    assert.equal(digitRepoPass2.plan?.previewAlias, digitRepoPass1.plan?.previewAlias);

    const longAlias = resolvePreviewAlias({
      rawAlias: "very-long-feature-branch-preview-name-for-monorepo-workspace",
      repository: "acme/extremely-long-repository-name-here",
      targetNumber: 123,
      commitSha: sampleSha,
      projectName: DEFAULT_PRIVATE_PREVIEW_PROJECT,
    });
    assert.equal(longAlias.error, null);
    assert.ok(longAlias.value.length + 1 + DEFAULT_PRIVATE_PREVIEW_PROJECT.length <= 63);
    assert.match(longAlias.value, /^[a-z][a-z0-9-]*-[0-9a-f]{4}-[0-9a-f]{8}$/u);
    const longAliasRoundTrip = resolvePreviewAlias({
      rawAlias: longAlias.value,
      repository: "acme/extremely-long-repository-name-here",
      targetNumber: 123,
      commitSha: sampleSha,
      projectName: DEFAULT_PRIVATE_PREVIEW_PROJECT,
    });
    assert.equal(longAliasRoundTrip.value, longAlias.value);

    assert.equal(validatePreviewInput({ buildDir: "../outside", commitSha: sampleSha }).ok, false);
    assert.equal(validatePreviewInput({ buildDir: ".", commitSha: sampleSha }).ok, false);
    assert.equal(validatePreviewInput({ buildDir: "", commitSha: sampleSha }).ok, false);
    assert.equal(validatePreviewInput({ buildDir: "/", commitSha: sampleSha }).ok, false);
    assert.equal(validatePreviewInput({ buildDir: "///", commitSha: sampleSha }).ok, false);
    assert.equal(
      validatePreviewInput({ buildDir: ".git/objects", commitSha: sampleSha }).ok,
      false,
    );
    assert.equal(
      validatePreviewInput({ projectName: "Bad_Project!", commitSha: sampleSha }).ok,
      false,
    );
    assert.equal(validatePreviewInput({ commitSha: "not-a-sha" }).ok, false);
    assert.equal(validatePreviewInput({ targetNumber: "0", commitSha: sampleSha }).ok, false);
  });

  it("resolves cloudflare-workers-assets and reports skipped-unconfigured when secrets are absent", () => {
    assert.ok(listPreviewProviders().some((p) => p.id === "cloudflare-workers-assets"));
    const provider = resolvePreviewProvider("cloudflare-workers-assets");
    assert.ok(provider);
    assert.equal(resolvePreviewProvider("cloudflare-pages"), null);
    assert.equal(resolvePreviewProvider("unknown-provider"), null);

    const unconfigured = evaluateProviderReadiness(
      provider,
      new Set(["PREVIEW_DEPLOY_ACCOUNT_ID"]),
    );
    assert.equal(unconfigured.ready, false);
    assert.equal(unconfigured.outcome, "skipped-unconfigured");
    assert.deepEqual(unconfigured.missingCredentials, ["PREVIEW_DEPLOY_TOKEN"]);

    const ready = evaluateProviderReadiness(
      provider,
      new Set(["PREVIEW_DEPLOY_TOKEN", "PREVIEW_DEPLOY_ACCOUNT_ID"]),
    );
    assert.equal(ready.ready, true);
    assert.equal(ready.outcome, "ready");
    assert.deepEqual(ready.missingCredentials, []);

    const summary = renderUnconfiguredSummary({
      provider: provider.id,
      missingCredentials: unconfigured.missingCredentials,
    });
    assert.match(summary, /skipped-unconfigured/u);
    assert.match(summary, /PREVIEW_DEPLOY_TOKEN/u);
  });

  it("enforces 4+ DNS labels on workers.dev URLs and round-trips canonical markers", () => {
    const validUrl = validatePreviewUrl(
      "https://demo-n42-melodic-previews-public.acctsub.workers.dev/",
      [".workers.dev"],
      4,
    );
    assert.equal(validUrl.ok, true);
    assert.equal(validUrl.url, "https://demo-n42-melodic-previews-public.acctsub.workers.dev/");

    assert.equal(validatePreviewUrl("https://acctsub.workers.dev/", [".workers.dev"], 4).ok, false);
    assert.equal(validatePreviewUrl("https://workers.dev/", [".workers.dev"], 4).ok, false);
    assert.equal(validatePreviewUrl("http://a-b.sub.workers.dev/", [".workers.dev"], 4).ok, false);
    assert.equal(
      validatePreviewUrl("https://user:pass@a-b.sub.workers.dev/", [".workers.dev"], 4).ok,
      false,
    );
    assert.equal(validatePreviewUrl("https://evil.example.com/", [".workers.dev"], 4).ok, false);

    const marker = formatPreviewMarker({
      provider: "cloudflare-workers-assets",
      url: validUrl.url,
      sha: sampleSha,
    });
    assert.equal(
      marker,
      `<!-- automation-preview:v1 provider=cloudflare-workers-assets url=${validUrl.url} sha=${sampleSha} -->`,
    );
    assert.equal(
      formatPreviewProjectKeyMarker(
        "cloudflare-workers-assets",
        "melodic-previews-public",
        "demo-n42",
      ),
      "<!-- automation-preview-key:cloudflare-workers-assets/melodic-previews-public/demo-n42 -->",
    );

    const comment = renderPreviewComment({
      provider: "cloudflare-workers-assets",
      url: validUrl.url,
      sha: sampleSha,
      projectName: "melodic-previews-public",
      previewAlias: "demo-n42",
      deploymentId: "ver-123",
      runUrl: "https://github.com/acme/demo/actions/runs/99",
    });
    assert.ok(comment.startsWith(marker));
    assert.deepEqual(parsePreviewMarker(comment, [".workers.dev"], 4), {
      provider: "cloudflare-workers-assets",
      url: validUrl.url,
      sha: sampleSha,
    });
  });
});
