import {
  formatPreviewProjectKeyMarker,
  renderPreviewPrComment,
  resolvePreviewProvider,
  validatePreviewUrl,
} from "#automation-core/capabilities/preview-deploy";
import { upsertStickyComment } from "#automation-core/code-hosting";

const REQUEST_TIMEOUT_MS = 15_000;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/u;

function buildGitHubHeaders(token) {
  return {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "user-agent": "melodic-ci-workflows-preview-deploy",
    "x-github-api-version": "2022-11-28",
  };
}

function createFetchOctokit({ apiUrl, token, fetchImpl }) {
  const base = apiUrl.replace(/\/+$/u, "");
  const headers = buildGitHubHeaders(token);
  const requestJson = async (method, endpoint, body) => {
    const res = await fetchImpl(`${base}${endpoint}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw Object.assign(
        new Error(`GitHub REST ${method} ${endpoint} failed (HTTP ${res.status})`),
        {
          status: res.status,
        },
      );
    }
    return { data: await res.json() };
  };

  return {
    async paginate(fn, params) {
      const all = [];
      for (let page = 1; page <= 20; page += 1) {
        const res = await fn({ ...params, per_page: 100, page });
        const items = Array.isArray(res?.data) ? res.data : [];
        all.push(...items);
        if (items.length < 100) break;
      }
      return all;
    },
    rest: {
      issues: {
        listComments: ({ owner, repo, issue_number, per_page = 100, page = 1 }) =>
          requestJson(
            "GET",
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issue_number}/comments?per_page=${per_page}&page=${page}`,
          ),
        createComment: ({ owner, repo, issue_number, body }) =>
          requestJson(
            "POST",
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issue_number}/comments`,
            { body },
          ),
        updateComment: ({ owner, repo, comment_id, body }) =>
          requestJson(
            "PATCH",
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/comments/${comment_id}`,
            { body },
          ),
      },
    },
  };
}

export async function publishPreviewComment({
  apiUrl,
  token,
  repository,
  prNumber,
  provider,
  previewUrl,
  commitSha,
  projectName,
  deploymentId,
  runUrl,
  fetchImpl = fetch,
}) {
  if (!token) {
    throw new Error("GH_TOKEN is required to publish preview PR comment");
  }
  const [owner = "", repo = ""] = String(repository || "").split("/");
  if (!owner || !repo) {
    throw new Error(`Invalid GITHUB_REPOSITORY "${repository}"`);
  }
  const descriptor = resolvePreviewProvider(provider);
  if (!descriptor) {
    throw new Error(`Unsupported preview provider "${provider}" for comment publication`);
  }
  const normalizedSha = String(commitSha || "")
    .trim()
    .toLowerCase();
  if (!COMMIT_SHA_RE.test(normalizedSha)) {
    throw new Error(`Invalid preview commit SHA "${commitSha}" for comment publication`);
  }
  const urlCheck = validatePreviewUrl(String(previewUrl || ""), descriptor.allowedHostSuffixes);
  if (!urlCheck.ok) {
    throw new Error(`Invalid preview URL for comment publication: ${urlCheck.error}`);
  }
  const normalizedProject = String(projectName || "")
    .trim()
    .toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/u.test(normalizedProject)) {
    throw new Error(`Invalid preview project-name "${projectName}" for comment publication`);
  }
  const body = renderPreviewPrComment({
    provider: descriptor.id,
    url: urlCheck.url,
    sha: normalizedSha,
    projectName: normalizedProject,
    deploymentId,
    runUrl,
  });
  const projectKeyMarker = formatPreviewProjectKeyMarker(descriptor.id, normalizedProject);
  const github = createFetchOctokit({ apiUrl, token, fetchImpl });
  return await upsertStickyComment({
    github,
    repo: { owner, repo },
    issueNumber: prNumber,
    body,
    markers: [projectKeyMarker],
  });
}
