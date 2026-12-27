import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildContextManifest,
  formatUntrustedPrefetchedDocument,
  isAllowedPrefetchContentType,
  isAllowlistedPrefetchUrl,
  parseAllowedPrefetchHosts,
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
      parsePrefetchUrls(
        ["https://raw.githubusercontent.com/acme/standards/main/README.md"],
        undefined,
        { currentRepository: "acme/demo-app" },
      ).ok,
      false,
    );
    assert.equal(
      parsePrefetchUrls([
        `https://raw.githubusercontent.com/acme/standards/${"a".repeat(40)}/README.md`,
      ]).ok,
      false,
      "raw.githubusercontent.com fails closed when no owner or repository context is injected",
    );
    assert.equal(
      parsePrefetchUrls(
        [`https://raw.githubusercontent.com/acme/standards/${"a".repeat(40)}/README.md`],
        undefined,
        { currentRepository: "acme/demo-app" },
      ).ok,
      true,
    );
    assert.equal(
      parsePrefetchUrls(
        [`https://raw.githubusercontent.com/other-org/standards/${"a".repeat(40)}/README.md`],
        undefined,
        { currentRepository: "acme/demo-app" },
      ).ok,
      false,
    );
    assert.equal(
      parsePrefetchUrls(
        [`https://raw.githubusercontent.com/synth-org/standards/${"b".repeat(40)}/README.md`],
        undefined,
        { allowedRawOwners: ["synth-org"] },
      ).ok,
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
      prefetchUrls: [
        "https://docs.github.com/en/actions",
        `https://raw.githubusercontent.com/acme/standards/${"c".repeat(40)}/GUIDE.md`,
      ],
    });
    assert.equal(decision.ok, true);
    assert.deepEqual(decision.context?.context_repos, ["acme/lib-a"]);
    assert.deepEqual(decision.context?.prefetch_urls, [
      "https://docs.github.com/en/actions",
      `https://raw.githubusercontent.com/acme/standards/${"c".repeat(40)}/GUIDE.md`,
    ]);
  });

  it("merges validated repo-configured allowedPrefetchHosts and preserves 10-URL and port caps", () => {
    const ok = parsePrefetchUrls(
      ["https://threejs.org/docs/index.html", "https://docs.github.com/en/actions"],
      ["threejs.org", "pixijs.com"],
    );
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.urls, [
      "https://threejs.org/docs/index.html",
      "https://docs.github.com/en/actions",
    ]);

    assert.equal(
      parsePrefetchUrls(["https://threejs.org:443/docs"], ["threejs.org"]).ok,
      true,
      "default HTTPS port 443 normalizes cleanly",
    );
    const customPort = parsePrefetchUrls(["https://threejs.org:8443/docs"], ["threejs.org"]);
    assert.equal(customPort.ok, false);
    assert.match(customPort.error, /non-default port/u);

    const elevenUrls = Array.from({ length: 11 }, (_, i) => `https://threejs.org/docs/${i}`);
    const tooMany = parsePrefetchUrls(elevenUrls, ["threejs.org"]);
    assert.equal(tooMany.ok, false);
    assert.match(tooMany.error, /maximum of 10 URLs/u);

    const prepared = prepareAdHocContext({
      eventName: "workflow_dispatch",
      capability: "scan-architecture",
      mode: "readonly",
      headSha: "a".repeat(40),
      repository: "acme/games",
      runId: "12346",
      prefetchUrls: ["https://threejs.org/docs/index.html"],
      allowedPrefetchHosts: '["threejs.org"]',
    });
    assert.equal(prepared.ok, true);
    assert.deepEqual(prepared.context?.prefetch_urls, ["https://threejs.org/docs/index.html"]);
  });

  it("rejects SSRF, IP literals, wildcards, internal suffixes, uppercase, ports, paths, duplicates, >20 hosts, and raw.githubusercontent.com", () => {
    const invalidHosts = [
      "127.0.0.1",
      "169.254.169.254",
      "10.0.0.1",
      "192.168.1.1",
      "[::1]",
      "::1",
      "*.example.com",
      "*",
      "https://threejs.org",
      "threejs.org/docs",
      "threejs.org:443",
      "user@threejs.org",
      "threejs.org.",
      "ThreeJS.org",
      " threejs.org",
      "threejs.org ",
      "-bad.example.com",
      "bad-.example.com",
      "bad..example.com",
      "localhost",
      "sub.localhost",
      "printer.local",
      "host.localdomain",
      "metadata.google.internal",
      "router.lan",
      "home.arpa",
      "box.home.arpa",
      "1.0.0.127.in-addr.arpa",
      "nas.home",
      "wiki.intranet",
      "docs.corp",
      "app.private",
      "127.0.0.1.nip.io",
      "127-0-0-1.sslip.io",
      "10.0.0.1.xip.io",
      "raw.githubusercontent.com",
    ];
    for (const badHost of invalidHosts) {
      assert.equal(
        parseAllowedPrefetchHosts([badHost]).ok,
        false,
        `expected ${badHost} to be rejected`,
      );
      assert.equal(
        parsePrefetchUrls(["https://docs.github.com/en"], [badHost]).ok,
        false,
        `expected parsePrefetchUrls to fail closed for ${badHost}`,
      );
    }

    assert.equal(parseAllowedPrefetchHosts(["threejs.org", "threejs.org"]).ok, false);
    assert.equal(parseAllowedPrefetchHosts("threejs.org").ok, false);
    assert.equal(parseAllowedPrefetchHosts("{bad").ok, false);
    const twentyOne = Array.from({ length: 21 }, (_, i) => `host${i}.example.com`);
    assert.equal(parseAllowedPrefetchHosts(twentyOne).ok, false);

    assert.equal(
      isAllowlistedPrefetchUrl(
        new URL("https://raw.githubusercontent.com/untrusted/repo/main/README.md"),
        new Set(["raw.githubusercontent.com"]),
        { allowedRawOwners: ["acme"] },
      ),
      false,
      "raw.githubusercontent.com must never bypass pinned owner-scoped path enforcement",
    );
    assert.equal(
      isAllowlistedPrefetchUrl(new URL("https://localhost/secret"), new Set(["localhost"])),
      false,
      "isAllowlistedPrefetchUrl must defend against unvalidated extra host sets",
    );
  });

  it("enforces text/doc content-types for prefetched responses", () => {
    for (const okType of [
      "text/plain",
      "text/markdown; charset=utf-8",
      "text/html; charset=UTF-8",
      "application/json",
      "application/xml",
      "application/xhtml+xml",
    ]) {
      assert.equal(isAllowedPrefetchContentType(okType), true, okType);
    }
    for (const badType of [
      "",
      "application/octet-stream",
      "application/pdf",
      "application/zip",
      "image/png",
      "video/mp4",
      "multipart/form-data",
    ]) {
      assert.equal(isAllowedPrefetchContentType(badType), false, badType);
    }
  });
});
