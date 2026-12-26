import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildContextManifest,
  formatUntrustedPrefetchedDocument,
  parseContextRepos,
  parsePrefetchUrls,
  prefetchFilenameForUrl,
  prepareAdHocContext,
} from "./index.ts";

describe("ad-hoc context_repos and prefetch_urls validation", () => {
  it("accepts same-owner context_repos, deduplicates, and rejects cross-owner or traversal slugs", () => {
    const ok = parseContextRepos(
      "acme/lib-a, acme/demo-app, ACME/LIB-A\nacme/.github\nacme/lib-b",
      "acme/demo-app",
    );
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.repos, ["acme/lib-a", "acme/.github", "acme/lib-b"]);

    const crossOwner = parseContextRepos(["other-org/repo"], "acme/demo-app");
    assert.equal(crossOwner.ok, false);
    assert.match(crossOwner.error, /current owner/i);

    assert.equal(parseContextRepos(["acme/bad..repo"], "acme/demo-app").ok, false);
    assert.equal(parseContextRepos(["acme/."], "acme/demo-app").ok, false);
    assert.equal(parseContextRepos(["acme/.."], "acme/demo-app").ok, false);
  });

  it("accepts allowlisted HTTPS documentation URLs and rejects HTTP, credentials, or unlisted hosts", () => {
    const ok = parsePrefetchUrls([
      "https://docs.github.com/en/actions",
      "https://developers.cloudflare.com/pages/",
    ]);
    assert.equal(ok.ok, true);
    assert.equal(ok.urls.length, 2);
    assert.match(prefetchFilenameForUrl(ok.urls[0] ?? "", 0), /^01-docs-github-com-/);

    assert.equal(parsePrefetchUrls(["http://docs.github.com/en"]).ok, false);
    assert.equal(parsePrefetchUrls(["https://user:pass@docs.github.com/en"]).ok, false);
    assert.equal(parsePrefetchUrls(["https://evil.example.com/secret"]).ok, false);
    assert.equal(
      parsePrefetchUrls(["https://raw.githubusercontent.com/untrusted/repo/main/README.md"]).ok,
      false,
    );
    assert.equal(
      parsePrefetchUrls([
        "https://raw.githubusercontent.com/melodic-software/standards/main/README.md",
      ]).ok,
      false,
    );
    assert.equal(
      parsePrefetchUrls([
        `https://raw.githubusercontent.com/melodic-software/standards/${"a".repeat(40)}/README.md`,
      ]).ok,
      true,
    );
  });

  it("wraps prefetched documents in untrusted tags and builds MANIFEST.json cleanly", () => {
    const doc = formatUntrustedPrefetchedDocument(
      "https://docs.github.com/en/actions",
      "<script>alert(1)</script> docs body",
    );
    assert.ok(doc.content.includes("<untrusted-prefetched-doc>"));
    assert.equal(doc.content.includes("<script>"), false);
    assert.equal(doc.sha256.length, 64);

    const manifest = buildContextManifest({
      contextRepos: [
        {
          repository: "acme/lib-a",
          sha: "a".repeat(40),
          path: ".automation-context/repos/acme/lib-a",
        },
      ],
      prefetchedUrls: [
        {
          url: "https://docs.github.com/en/actions",
          path: ".automation-context/fetched/01-docs-github-com-en-actions.md",
          bytes: doc.bytes,
          sha256: doc.sha256,
        },
      ],
    });
    assert.equal(manifest.schema_version, 1);
    assert.equal(manifest.context_repos.length, 1);
    assert.equal(manifest.prefetched_urls.length, 1);
  });

  it("surfaces context_repos and prefetch_urls inside prepareAdHocContext", () => {
    const decision = prepareAdHocContext({
      eventName: "workflow_dispatch",
      capability: "scan-architecture",
      mode: "readonly",
      headSha: "a".repeat(40),
      repository: "acme/demo-app",
      runId: "12345",
      contextRepos: ["acme/lib-a"],
      prefetchUrls: ["https://docs.github.com/en/actions"],
    });
    assert.equal(decision.ok, true);
    assert.deepEqual(decision.context?.context_repos, ["acme/lib-a"]);
    assert.deepEqual(decision.context?.prefetch_urls, ["https://docs.github.com/en/actions"]);
  });
});
