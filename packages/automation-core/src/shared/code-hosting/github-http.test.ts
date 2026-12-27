import assert from "node:assert/strict";
import { test } from "node:test";

import { buildGithubApiHeaders, GITHUB_API_VERSION, GITHUB_JSON_ACCEPT } from "./github-http.ts";

test("buildGithubApiHeaders sets standard GitHub REST headers and omits empty optional headers", () => {
  assert.deepEqual(buildGithubApiHeaders(), {
    Accept: GITHUB_JSON_ACCEPT,
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
  });

  assert.deepEqual(
    buildGithubApiHeaders({
      token: "tok_123",
      jsonBody: true,
      userAgent: "example-agent",
    }),
    {
      Accept: GITHUB_JSON_ACCEPT,
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
      Authorization: "Bearer tok_123",
      "Content-Type": "application/json",
      "User-Agent": "example-agent",
    },
  );
});

test("buildGithubApiHeaders trims token and userAgent and supports custom accept or version opt-out", () => {
  assert.deepEqual(
    buildGithubApiHeaders({
      token: "   ",
      userAgent: "  ",
      accept: "application/vnd.github.raw+json",
      includeApiVersion: false,
    }),
    {
      Accept: "application/vnd.github.raw+json",
    },
  );
});
