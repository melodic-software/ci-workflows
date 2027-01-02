import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ALLOWED_PERSISTENT_EVENTS,
  DEFAULT_INTAKE_RELAY_ASSETS_BINDING,
  DEFAULT_INTAKE_RELAY_COMPATIBILITY_DATE,
  DEFAULT_INTAKE_RELAY_MODULE_NAME,
  DEFAULT_INTAKE_RELAY_PATHS,
  DEFAULT_INTAKE_SERVICE_BINDING_NAME,
  DEFAULT_INTAKE_SERVICE_NAME,
  DEFAULT_PREVIEW_LIFECYCLE,
  DEFAULT_PREVIEW_PROVIDER,
  DEFAULT_PRIVATE_PREVIEW_PROJECT,
  DEFAULT_PUBLIC_PREVIEW_PROJECT,
  DEFAULT_SHARED_PREVIEW_PROJECT,
  evaluateProviderReadiness,
  formatPreviewArtifactName,
  formatPreviewDocumentName,
  formatPreviewMarker,
  isAllowedPersistentEvent,
  isPreviewDue,
  isSharedEphemeralPreviewProject,
  listPreviewProviders,
  PREVIEW_ACCESS_TIERS,
  PREVIEW_LIFECYCLE_RETENTION_NOTES,
  PREVIEW_LIFECYCLES,
  parsePreviewLifecycle,
  parsePreviewMarker,
  renderPreviewDocument,
  renderUnconfiguredSummary,
  resolveDefaultProjectName,
  resolvePreviewAlias,
  resolvePreviewIntakeRelayConfig,
  resolvePreviewProvider,
  SHARED_EPHEMERAL_PREVIEW_PROJECTS,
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
    assert.equal(pub.plan?.lifecycle, DEFAULT_PREVIEW_LIFECYCLE);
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
    assert.equal(validatePreviewInput({ lifecycle: "permanent", commitSha: sampleSha }).ok, false);
  });

  it("enforces fail-closed persistent lifecycle invariants and shared ephemeral pool guards", () => {
    assert.deepEqual(PREVIEW_LIFECYCLES, ["ephemeral", "persistent"]);
    assert.deepEqual(PREVIEW_ACCESS_TIERS, ["public", "shared", "private"]);
    assert.deepEqual(SHARED_EPHEMERAL_PREVIEW_PROJECTS, [
      DEFAULT_PUBLIC_PREVIEW_PROJECT,
      DEFAULT_SHARED_PREVIEW_PROJECT,
      DEFAULT_PRIVATE_PREVIEW_PROJECT,
    ]);
    assert.equal(parsePreviewLifecycle(undefined).value, "ephemeral");
    assert.equal(parsePreviewLifecycle("persistent").value, "persistent");
    assert.equal(parsePreviewLifecycle("bogus").ok, false);
    assert.equal(isSharedEphemeralPreviewProject("Melodic-Previews-Shared"), true);
    assert.equal(
      isSharedEphemeralPreviewProject("custom-shared-pool", ["custom-shared-pool"]),
      true,
    );
    assert.equal(isSharedEphemeralPreviewProject("my-dedicated-site"), false);

    const dedicated = validatePreviewInput({
      lifecycle: "persistent",
      projectName: "my-dedicated-docs-worker-with-a-very-long-name-54chars",
      commitSha: sampleSha,
      repository: "acme/docs",
      repositoryVisibility: "public",
      eventName: "workflow_dispatch",
    });
    assert.equal(dedicated.ok, true);
    assert.equal(dedicated.plan?.lifecycle, "persistent");
    assert.equal(
      dedicated.plan?.projectName,
      "my-dedicated-docs-worker-with-a-very-long-name-54chars",
    );
    assert.equal(dedicated.plan?.previewAlias, "");

    assert.deepEqual(ALLOWED_PERSISTENT_EVENTS, [
      "push",
      "workflow_dispatch",
      "release",
      "schedule",
    ]);
    assert.equal(isAllowedPersistentEvent("push"), true);
    assert.equal(isAllowedPersistentEvent("pull_request_review"), false);
    assert.equal(isAllowedPersistentEvent(""), false);

    const omittedProject = validatePreviewInput({
      lifecycle: "persistent",
      commitSha: sampleSha,
      repository: "acme/docs",
      repositoryVisibility: "public",
      eventName: "workflow_dispatch",
    });
    assert.equal(omittedProject.ok, false);
    assert.match(omittedProject.errors.join("; "), /explicit dedicated project-name/u);

    for (const pool of SHARED_EPHEMERAL_PREVIEW_PROJECTS) {
      const poolResult = validatePreviewInput({
        lifecycle: "persistent",
        projectName: pool,
        commitSha: sampleSha,
        eventName: "push",
      });
      assert.equal(poolResult.ok, false);
      assert.match(poolResult.errors.join("; "), /cannot target shared ephemeral preview pool/u);
    }

    const withAlias = validatePreviewInput({
      lifecycle: "persistent",
      projectName: "my-dedicated-site",
      previewAlias: "custom-alias",
      commitSha: sampleSha,
      eventName: "workflow_dispatch",
    });
    assert.equal(withAlias.ok, false);
    assert.match(withAlias.errors.join("; "), /preview-alias is not supported/u);

    for (const untrustedEvent of [
      "",
      "pull_request",
      "pull_request_target",
      "pull_request_review",
      "issue_comment",
      "unknown_event",
    ]) {
      const blocked = validatePreviewInput({
        lifecycle: "persistent",
        projectName: "my-dedicated-site",
        commitSha: sampleSha,
        eventName: untrustedEvent,
      });
      assert.equal(blocked.ok, false);
      assert.match(blocked.errors.join("; "), /not permitted on/u);
    }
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
      `<!-- automation-preview:v1 provider=cloudflare-workers-assets url=${validUrl.url} sha=${sampleSha} lifecycle=ephemeral -->`,
    );

    const document = renderPreviewDocument({
      provider: "cloudflare-workers-assets",
      lifecycle: "ephemeral",
      url: validUrl.url,
      sha: sampleSha,
      projectName: "melodic-previews-public",
      previewAlias: "demo-n42",
      deploymentId: "ver-123",
      runUrl: "https://github.com/acme/demo/actions/runs/99",
    });
    assert.equal(
      document,
      [
        marker,
        "",
        "### Interactive Preview Ready",
        "",
        `**Preview URL:** [${validUrl.url}](${validUrl.url})`,
        "",
        "| Field | Value |",
        "| --- | --- |",
        "| Provider | `cloudflare-workers-assets` |",
        `| Lifecycle | \`ephemeral\` (${PREVIEW_LIFECYCLE_RETENTION_NOTES.ephemeral}) |`,
        "| Project | `melodic-previews-public` |",
        "| Alias | `demo-n42` |",
        "| Deployed commit | `aaaaaaa` |",
        "| Deployment ID | `ver-123` |",
        "| Workflow run | [View run](https://github.com/acme/demo/actions/runs/99) |",
        "",
      ].join("\n"),
    );
    assert.deepEqual(parsePreviewMarker(document, [".workers.dev"], 4), {
      provider: "cloudflare-workers-assets",
      url: validUrl.url,
      sha: sampleSha,
      lifecycle: "ephemeral",
    });

    const legacyMarker = `<!-- automation-preview:v1 provider=cloudflare-workers-assets url=${validUrl.url} sha=${sampleSha} -->`;
    assert.deepEqual(parsePreviewMarker(legacyMarker, [".workers.dev"], 4), {
      provider: "cloudflare-workers-assets",
      url: validUrl.url,
      sha: sampleSha,
      lifecycle: "ephemeral",
    });
    assert.equal(
      parsePreviewMarker(
        `<!-- automation-preview:v1 provider=cloudflare-workers-assets url=${validUrl.url} sha=${sampleSha} lifecycle=bogus -->`,
        [".workers.dev"],
        4,
      ),
      null,
    );

    const persistentUrl = "https://my-docs-site.acctsub.workers.dev/";
    const persistentDocument = renderPreviewDocument({
      provider: "cloudflare-workers-assets",
      lifecycle: "persistent",
      url: persistentUrl,
      sha: sampleSha,
      projectName: "my-docs-site",
      previewAlias: "",
      deploymentId: "dep-999",
      runUrl: "",
    });
    assert.ok(
      persistentDocument.startsWith(
        `<!-- automation-preview:v1 provider=cloudflare-workers-assets url=${persistentUrl} sha=${sampleSha} lifecycle=persistent -->`,
      ),
    );
    assert.match(persistentDocument, new RegExp(PREVIEW_LIFECYCLE_RETENTION_NOTES.persistent, "u"));
    assert.match(persistentDocument, /^\| Deployment ID \| `dep-999` \|$/mu);
    assert.equal(persistentDocument.includes("| Alias |"), false);
    assert.equal(persistentDocument.includes("| Workflow run |"), false);
    assert.deepEqual(parsePreviewMarker(persistentDocument, [".workers.dev"], 4), {
      provider: "cloudflare-workers-assets",
      url: persistentUrl,
      sha: sampleSha,
      lifecycle: "persistent",
    });
  });

  it("names a document after its page title, in the characters that GitHub accepts", () => {
    for (const [title, name] of [
      ["Level map", "Level map"],
      ["  Q3: plan & (draft)\n v2! ", "Q3 plan draft v2"],
      ["Übersicht für José 東京", "Übersicht für José 東京"],
      ["--- .hidden name_", "hidden name"],
      ["pr-review-verdict", "Preview pr-review-verdict"],
      ["2027", "Preview 2027"],
      ["<>&", ""],
    ] as const) {
      assert.equal(formatPreviewDocumentName(title), name);
    }
    assert.equal(formatPreviewDocumentName(`a ${"b".repeat(200)}`).length, 80);
  });

  it("calls a preview due exactly when its grace period has passed", () => {
    const now = Date.parse("2027-01-10T12:00:00Z");
    const isDue = (closedAt: string | null, retentionDaysAfterClose: number) =>
      isPreviewDue({ closedAt, retentionDaysAfterClose, now });
    assert.equal(isDue(null, 0), false);
    assert.equal(isDue("2027-01-10T12:00:00Z", 0), true);
    assert.equal(isDue("2027-01-09T12:00:00Z", 1), true);
    assert.equal(isDue("2027-01-09T12:00:01Z", 1), false);
    assert.throws(() => isDue("soon", 1), /closing time/u);
  });

  it("keeps document cells inside their table row and refuses a URL it cannot link", () => {
    const fields = {
      provider: "cloudflare-workers-assets",
      lifecycle: "ephemeral",
      url: "https://demo-n42.acctsub.workers.dev/",
      sha: sampleSha,
      projectName: "demo",
      previewAlias: "demo-n42",
      deploymentId: "ver|1`\n--> @team",
      runUrl: "javascript:alert(1)",
    } as const;
    const document = renderPreviewDocument(fields);
    const idRow = document.split("\n").find((line) => line.startsWith("| Deployment ID |"));
    assert.equal(idRow, "| Deployment ID | `ver\\|1' --&gt; @\u200Bteam` |");
    assert.equal(document.includes("javascript:"), false);
    assert.throws(
      () => renderPreviewDocument({ ...fields, url: "https://demo.workers.dev/) [x](https://e" }),
      /Cannot link preview URL/u,
    );
  });

  it("keeps distinct projects separate even when their names both prefix the alias", () => {
    const input = { repository: "acme/demo-app", targetNumber: 42, commitSha: sampleSha };
    const first = validatePreviewInput({ ...input, projectName: "demo" }).plan;
    const second = validatePreviewInput({ ...input, projectName: "demo-app" }).plan;
    assert.ok(first && second);
    assert.equal(first.previewAlias, second.previewAlias);
    assert.notEqual(formatPreviewArtifactName(first), formatPreviewArtifactName(second));
    const next = validatePreviewInput({
      ...input,
      projectName: "demo",
      commitSha: "b".repeat(40),
    }).plan;
    assert.ok(next);
    assert.equal(formatPreviewArtifactName(first), formatPreviewArtifactName(next));
  });

  it("names the artifact with safe project and alias components", () => {
    const target = { projectName: "my-docs-site", previewAlias: "demo-n42-0a1b2c3d" } as const;
    assert.equal(
      formatPreviewArtifactName({ ...target, lifecycle: "ephemeral" }),
      "preview-my-docs-site.demo-n42-0a1b2c3d",
    );
    assert.equal(
      formatPreviewArtifactName({ ...target, lifecycle: "persistent" }),
      "preview-my-docs-site",
    );
    for (const [previewAlias, expected] of [
      ["Demo (PR 42)", "preview-my-docs-site.demo-pr-42"],
      ["feat/new\\ui:v2", "preview-my-docs-site.feat-new-ui-v2"],
      ["../a\r\nb\u202E", "preview-my-docs-site.a-b"],
    ] as const) {
      assert.equal(
        formatPreviewArtifactName({ ...target, lifecycle: "ephemeral", previewAlias }),
        expected,
      );
    }
    for (const previewAlias of ["", "()/"]) {
      assert.throws(
        () => formatPreviewArtifactName({ ...target, lifecycle: "ephemeral", previewAlias }),
        /Cannot name the ephemeral preview artifact/u,
      );
    }
  });

  it("accepts an optional pr or issue target kind and rejects anything else", () => {
    const input = { commitSha: sampleSha, targetNumber: "42" };
    assert.equal(validatePreviewInput(input).plan?.targetKind, null);
    assert.equal(validatePreviewInput({ ...input, targetKind: " PR " }).plan?.targetKind, "pr");
    assert.equal(validatePreviewInput({ ...input, targetKind: "issue" }).plan?.targetKind, "issue");
    const rejected = validatePreviewInput({ ...input, targetKind: "discussion" });
    assert.equal(rejected.ok, false);
    assert.deepEqual(rejected.errors, ['target-kind "discussion" must be one of: pr, issue']);
  });

  it("resolves same-origin intake relay defaults for shared pool, supports private opt-in, and fails closed on public pool", () => {
    const shared = resolvePreviewIntakeRelayConfig({ projectName: DEFAULT_SHARED_PREVIEW_PROJECT });
    assert.equal(shared.ok, true);
    assert.deepEqual(shared.config, {
      bindingName: DEFAULT_INTAKE_SERVICE_BINDING_NAME,
      serviceName: DEFAULT_INTAKE_SERVICE_NAME,
      assetsBindingName: DEFAULT_INTAKE_RELAY_ASSETS_BINDING,
      moduleName: DEFAULT_INTAKE_RELAY_MODULE_NAME,
      compatibilityDate: DEFAULT_INTAKE_RELAY_COMPATIBILITY_DATE,
      runWorkerFirstPaths: DEFAULT_INTAKE_RELAY_PATHS,
    });

    const sharedDisabled = resolvePreviewIntakeRelayConfig({
      projectName: DEFAULT_SHARED_PREVIEW_PROJECT,
      enabled: false,
    });
    assert.equal(sharedDisabled.ok, true);
    assert.equal(sharedDisabled.config, null);

    const disabledBeatsService = resolvePreviewIntakeRelayConfig({
      projectName: DEFAULT_SHARED_PREVIEW_PROJECT,
      enabled: false,
      serviceName: DEFAULT_INTAKE_SERVICE_NAME,
    });
    assert.equal(disabledBeatsService.ok, true);
    assert.equal(disabledBeatsService.config, null);

    const pub = resolvePreviewIntakeRelayConfig({ projectName: DEFAULT_PUBLIC_PREVIEW_PROJECT });
    assert.equal(pub.ok, true);
    assert.equal(pub.config, null);

    const pubEnabled = resolvePreviewIntakeRelayConfig({
      projectName: DEFAULT_PUBLIC_PREVIEW_PROJECT,
      enabled: true,
    });
    assert.equal(pubEnabled.ok, false);
    assert.match(pubEnabled.error ?? "", /only permitted on Access-protected preview pools/u);

    const pubService = resolvePreviewIntakeRelayConfig({
      projectName: DEFAULT_PUBLIC_PREVIEW_PROJECT,
      serviceName: DEFAULT_INTAKE_SERVICE_NAME,
    });
    assert.equal(pubService.ok, false);
    assert.match(pubService.error ?? "", /only permitted on Access-protected preview pools/u);

    const arbitraryProject = resolvePreviewIntakeRelayConfig({
      projectName: "my-dedicated-site",
      enabled: true,
    });
    assert.equal(arbitraryProject.ok, false);
    assert.match(arbitraryProject.error ?? "", /only permitted on Access-protected preview pools/u);

    const privDefault = resolvePreviewIntakeRelayConfig({
      projectName: DEFAULT_PRIVATE_PREVIEW_PROJECT,
    });
    assert.equal(privDefault.ok, true);
    assert.equal(privDefault.config, null);

    const privOptIn = resolvePreviewIntakeRelayConfig({
      projectName: DEFAULT_PRIVATE_PREVIEW_PROJECT,
      serviceName: DEFAULT_INTAKE_SERVICE_NAME,
    });
    assert.equal(privOptIn.ok, true);
    assert.equal(privOptIn.config?.serviceName, DEFAULT_INTAKE_SERVICE_NAME);

    const unallowlistedService = resolvePreviewIntakeRelayConfig({
      projectName: DEFAULT_PRIVATE_PREVIEW_PROJECT,
      serviceName: "other-internal-worker",
    });
    assert.equal(unallowlistedService.ok, false);
    assert.match(unallowlistedService.error ?? "", /not in the allowlist/u);
  });
});
