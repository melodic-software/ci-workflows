const REPOSITORY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const SHA40_RE = /^[0-9a-f]{40}$/u;
const DEFAULT_API_URL = "https://api.github.com";

async function readErrorDetail(response) {
  try {
    const text = await response.text();
    return text.slice(0, 300).replace(/\s+/gu, " ").trim();
  } catch {
    return "";
  }
}

async function readJsonObjectSafe(response) {
  try {
    const parsed = await response.json();
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function buildStatusReceipt(sha, request, data) {
  return Object.freeze({
    published: true,
    sha,
    state: request.state,
    context: request.context,
    ...(data.id === undefined ? {} : { id: String(data.id) }),
    ...(typeof data.url === "string" ? { url: data.url } : {}),
  });
}

export function createGitHubCommitStatusPublisher({
  token,
  repository,
  apiUrl = DEFAULT_API_URL,
  fetchImpl = globalThis.fetch,
}) {
  const trimmedRepo = String(repository ?? "").trim();
  if (!REPOSITORY_RE.test(trimmedRepo)) {
    throw new Error(`Invalid repository '${trimmedRepo}'; expected owner/name`);
  }
  const trimmedToken = String(token ?? "").trim();
  if (trimmedToken === "") {
    throw new Error("GitHub token is required to publish commit status");
  }
  if (typeof fetchImpl !== "function") {
    throw new Error("A fetch implementation is required to publish commit status");
  }
  const baseApiUrl = String(apiUrl || DEFAULT_API_URL).replace(/\/+$/u, "");

  return Object.freeze({
    async publishStatus(request) {
      const sha = String(request.sha ?? "")
        .trim()
        .toLowerCase();
      if (!SHA40_RE.test(sha)) {
        throw new Error(`Invalid commit SHA '${sha}'; expected 40 lowercase hex characters`);
      }

      const endpoint = `${baseApiUrl}/repos/${trimmedRepo}/statuses/${sha}`;
      const body = {
        state: request.state,
        context: request.context,
        description: request.description,
        ...(request.targetUrl ? { target_url: request.targetUrl } : {}),
      };

      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${trimmedToken}`,
          "Content-Type": "application/json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        const detail = await readErrorDetail(response);
        throw new Error(
          `GitHub commit status API failed (${response.status}) for ${trimmedRepo}@${sha.slice(0, 7)}${detail ? `: ${detail}` : ""}`,
        );
      }

      const data = await readJsonObjectSafe(response);
      return buildStatusReceipt(sha, request, data);
    },
  });
}
