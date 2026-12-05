/**
 * GitHub GraphQL and Git Data REST API transport helpers for `publish-verified-commit`.
 */

import { CREATE_COMMIT_ON_BRANCH_MUTATION } from "../../../packages/factory-core/src/shared/verified-commit.mjs";

/**
 * Encode branch segments for GitHub Git Refs REST paths.
 * @param {string} branch
 * @returns {string}
 */
export function encodeRefPath(branch) {
  return branch.split("/").map(encodeURIComponent).join("/");
}

/**
 * Execute an authenticated GitHub REST API request.
 * @param {{
 *   readonly apiUrl: string;
 *   readonly token: string;
 *   readonly method: string;
 *   readonly endpoint: string;
 *   readonly body?: unknown;
 * }} req
 */
export async function restRequest({ apiUrl, token, method, endpoint, body }) {
  const base = apiUrl.replace(/\/+$/u, "");
  const response = await fetch(`${base}/${endpoint.replace(/^\/+/u, "")}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { message: text };
  }
  return { status: response.status, ok: response.ok, data };
}

/**
 * Read remote branch head SHA, returning `null` if the branch does not exist (`404`).
 * @param {{ readonly apiUrl: string; readonly token: string; readonly owner: string; readonly repo: string; readonly branch: string }} ctx
 * @returns {Promise<string | null>}
 */
export async function readRemoteBranchSha(ctx) {
  const res = await restRequest({
    apiUrl: ctx.apiUrl,
    token: ctx.token,
    method: "GET",
    endpoint: `repos/${ctx.owner}/${ctx.repo}/git/ref/heads/${encodeRefPath(ctx.branch)}`,
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(
      `Failed to read refs/heads/${ctx.branch} (${String(res.status)}): ${String(res.data?.message || "")}`,
    );
  }
  return String(res.data?.object?.sha || "");
}

/**
 * Execute GraphQL `createCommitOnBranch` and return the created commit OID.
 * @param {{
 *   readonly graphqlUrl: string;
 *   readonly token: string;
 *   readonly variables: unknown;
 * }} req
 * @returns {Promise<string>}
 */
export async function executeCreateCommitOnBranch({
  graphqlUrl,
  token,
  variables,
}) {
  const response = await fetch(graphqlUrl, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query: CREATE_COMMIT_ON_BRANCH_MUTATION,
      variables,
    }),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(
      `GraphQL createCommitOnBranch returned non-JSON (${String(response.status)})`,
    );
  }
  if (
    !response.ok ||
    (Array.isArray(parsed?.errors) && parsed.errors.length > 0)
  ) {
    const msg = Array.isArray(parsed?.errors)
      ? parsed.errors.map((e) => e.message).join("; ")
      : String(parsed?.message || `HTTP ${String(response.status)}`);
    throw new Error(`createCommitOnBranch failed: ${msg}`);
  }
  const oid = parsed?.data?.createCommitOnBranch?.commit?.oid;
  if (!oid || typeof oid !== "string") {
    throw new Error("createCommitOnBranch response missing commit.oid");
  }
  return oid;
}

/**
 * Verified commit via GitHub REST Git Data API when staged changes introduce mode `100755`
 * or when atomically replacing a branch ref on top of `baseSha` without pre-resetting it.
 * Omits `author` and `committer` so GitHub signs the commit with its web-flow key (`verified: true`).
 * @param {{
 *   readonly apiUrl: string;
 *   readonly token: string;
 *   readonly owner: string;
 *   readonly repo: string;
 *   readonly branch: string;
 *   readonly parentSha: string;
 *   readonly headline: string;
 *   readonly body: string;
 *   readonly additions: readonly { readonly path: string; readonly contents: string; readonly mode: string }[];
 *   readonly deletions: readonly { readonly path: string }[];
 *   readonly force?: boolean;
 * }} params
 * @returns {Promise<string>}
 */
export async function executeVerifiedRestCommit(params) {
  const parentRes = await restRequest({
    apiUrl: params.apiUrl,
    token: params.token,
    method: "GET",
    endpoint: `repos/${params.owner}/${params.repo}/git/commits/${params.parentSha}`,
  });
  if (!parentRes.ok) {
    throw new Error(
      `Failed to read parent commit ${params.parentSha} (${String(parentRes.status)})`,
    );
  }
  const baseTreeSha = String(parentRes.data?.tree?.sha || "");
  /** @type {{ path: string; mode: string; type: string; sha: string | null }[]} */
  const treeEntries = [];
  for (const add of params.additions) {
    const blobRes = await restRequest({
      apiUrl: params.apiUrl,
      token: params.token,
      method: "POST",
      endpoint: `repos/${params.owner}/${params.repo}/git/blobs`,
      body: { content: add.contents, encoding: "base64" },
    });
    if (!blobRes.ok || !blobRes.data?.sha) {
      throw new Error(
        `Failed to create blob for ${add.path} (${String(blobRes.status)})`,
      );
    }
    treeEntries.push({
      path: add.path,
      mode: add.mode,
      type: "blob",
      sha: String(blobRes.data.sha),
    });
  }
  for (const del of params.deletions) {
    treeEntries.push({
      path: del.path,
      mode: "100644",
      type: "blob",
      sha: null,
    });
  }
  const treeRes = await restRequest({
    apiUrl: params.apiUrl,
    token: params.token,
    method: "POST",
    endpoint: `repos/${params.owner}/${params.repo}/git/trees`,
    body: { base_tree: baseTreeSha, tree: treeEntries },
  });
  if (!treeRes.ok || !treeRes.data?.sha) {
    throw new Error(`Failed to create tree (${String(treeRes.status)})`);
  }
  const message = params.body
    ? `${params.headline}\n\n${params.body}`
    : params.headline;
  const commitRes = await restRequest({
    apiUrl: params.apiUrl,
    token: params.token,
    method: "POST",
    endpoint: `repos/${params.owner}/${params.repo}/git/commits`,
    body: {
      message,
      tree: String(treeRes.data.sha),
      parents: [params.parentSha],
    },
  });
  if (!commitRes.ok || !commitRes.data?.sha) {
    throw new Error(`Failed to create commit (${String(commitRes.status)})`);
  }
  const newSha = String(commitRes.data.sha);
  const patchRes = await restRequest({
    apiUrl: params.apiUrl,
    token: params.token,
    method: "PATCH",
    endpoint: `repos/${params.owner}/${params.repo}/git/refs/heads/${encodeRefPath(params.branch)}`,
    body: { sha: newSha, force: Boolean(params.force) },
  });
  if (!patchRes.ok) {
    throw new Error(
      `Failed to update refs/heads/${params.branch} (${String(patchRes.status)}): ${String(patchRes.data?.message || "")}`,
    );
  }
  return newSha;
}
