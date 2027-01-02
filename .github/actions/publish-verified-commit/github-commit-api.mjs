import { CREATE_COMMIT_ON_BRANCH_MUTATION } from "#automation-core/code-hosting";

function encodeRefPath(branch) {
  return branch.split("/").map(encodeURIComponent).join("/");
}

async function restRequest({ apiUrl, token, method, endpoint, body }) {
  const base = apiUrl.replace(/\/+$/u, "");
  const response = await fetch(`${base}/${endpoint.replace(/^\/+/u, "")}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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

export async function repoRequest(ctx, method, path, body) {
  return restRequest({
    apiUrl: ctx.apiUrl,
    token: ctx.token,
    method,
    endpoint: `repos/${ctx.owner}/${ctx.repo}/${path}`,
    body,
  });
}

export async function readRemoteBranchSha(ctx) {
  const res = await repoRequest(ctx, "GET", `git/ref/heads/${encodeRefPath(ctx.branch)}`);
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(
      `Failed to read refs/heads/${ctx.branch} (${String(res.status)}): ${String(res.data?.message || "")}`,
    );
  }
  return String(res.data?.object?.sha || "");
}

export async function findReadyPullRequest(ctx) {
  const query = new URLSearchParams({ state: "open", head: `${ctx.owner}:${ctx.branch}` });
  const res = await repoRequest(ctx, "GET", `pulls?${query}`);
  if (!res.ok) {
    throw new Error(
      `Failed to list the pull requests of ${ctx.branch} (${String(res.status)}): ${String(res.data?.message || "")}`,
    );
  }
  return res.data.find(({ draft }) => !draft)?.number ?? null;
}

export async function executeCreateCommitOnBranch({ graphqlUrl, token, variables }) {
  const response = await fetch(graphqlUrl, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query: CREATE_COMMIT_ON_BRANCH_MUTATION, variables }),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`GraphQL createCommitOnBranch returned non-JSON (${String(response.status)})`);
  }
  if (!response.ok || (Array.isArray(parsed?.errors) && parsed.errors.length > 0)) {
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

export async function executeVerifiedRestCommit(params) {
  const parentRes = await repoRequest(params, "GET", `git/commits/${params.parentSha}`);
  if (!parentRes.ok) {
    throw new Error(
      `Failed to read parent commit ${params.parentSha} (${String(parentRes.status)})`,
    );
  }
  const baseTreeSha = String(parentRes.data?.tree?.sha || "");
  const treeEntries = [];
  for (const add of params.additions) {
    const blobRes = await repoRequest(params, "POST", "git/blobs", {
      content: add.contents,
      encoding: "base64",
    });
    if (!blobRes.ok || !blobRes.data?.sha) {
      throw new Error(`Failed to create blob for ${add.path} (${String(blobRes.status)})`);
    }
    treeEntries.push({
      path: add.path,
      mode: add.mode,
      type: "blob",
      sha: String(blobRes.data.sha),
    });
  }
  for (const del of params.deletions) {
    treeEntries.push({ path: del.path, mode: "100644", type: "blob", sha: null });
  }
  const treeRes = await repoRequest(params, "POST", "git/trees", {
    base_tree: baseTreeSha,
    tree: treeEntries,
  });
  if (!treeRes.ok || !treeRes.data?.sha) {
    throw new Error(`Failed to create tree (${String(treeRes.status)})`);
  }
  const message = params.body ? `${params.headline}\n\n${params.body}` : params.headline;
  const commitRes = await repoRequest(params, "POST", "git/commits", {
    message,
    tree: String(treeRes.data.sha),
    parents: [params.parentSha],
  });
  if (!commitRes.ok || !commitRes.data?.sha) {
    throw new Error(`Failed to create commit (${String(commitRes.status)})`);
  }
  const newSha = String(commitRes.data.sha);
  const patchRes = await repoRequest(
    params,
    "PATCH",
    `git/refs/heads/${encodeRefPath(params.branch)}`,
    { sha: newSha, force: Boolean(params.force) },
  );
  if (!patchRes.ok) {
    throw new Error(
      `Failed to update refs/heads/${params.branch} (${String(patchRes.status)}): ${String(patchRes.data?.message || "")}`,
    );
  }
  return newSha;
}
