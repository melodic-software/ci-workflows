// @ts-check
"use strict";

const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { isDependabot } = require("./pull-facts.cjs");

/** @import { CreateProver } from "./types.ts" */

const UNREADABLE_REVIEWS = "its review runs cannot be read";

/** @param {unknown} error */
function readGhFailure(error) {
  const output = error instanceof Error && "stderr" in error ? String(error.stderr) : "";
  const status = Number(/\bHTTP (\d{3})\b/u.exec(output)?.[1]);
  return {
    status: status || undefined,
    refused: [401, 403].includes(status) && !/rate limit/iu.test(output),
  };
}

/** @type {CreateProver} */
async function createReviewProver({ env, fullName, branch, isPublic }) {
  const token = env.REVIEW_TOKEN || (isPublic ? env.READ_TOKEN : "");
  if (!token) return undefined;
  /** @param {string} file */
  const load = (file) =>
    import(pathToFileURL(path.join(__dirname, "..", "_review-verdict", file)).href);
  /** @type {typeof import("../_review-verdict/gh-client.mjs")} */
  const { createGhClient } = await load("gh-client.mjs");
  /** @type {typeof import("../_review-verdict/verify-verdict.mjs")} */
  const { proveReviewed } = await load("verify-verdict.mjs");
  const gh = createGhClient({
    env: { ...process.env, GH_TOKEN: token },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return (pr, actorsFile) => async () => {
    try {
      return proveReviewed({
        gh,
        repository: fullName,
        pull: {
          number: pr.number,
          headSha: pr.head.sha,
          headRef: pr.head.ref,
          headRepo: pr.head.repo?.full_name,
          createdAt: pr.created_at,
        },
        baseRef: branch,
        trustedActorsFile: actorsFile,
        isDependabot: isDependabot(pr),
      });
    } catch (error) {
      const { status, refused } = readGhFailure(error);
      if (refused) return UNREADABLE_REVIEWS;
      throw Object.assign(new Error("gh failed", { cause: error }), { status });
    }
  };
}

module.exports = { UNREADABLE_REVIEWS, createReviewProver };
