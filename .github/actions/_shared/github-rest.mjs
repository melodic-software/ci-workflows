export function budgetedClient(
  env,
  { budget = Number.POSITIVE_INFINITY, fetchImpl = (url, init) => fetch(url, init) } = {},
) {
  let used = 0;
  const call = async (method, apiPath, body) => {
    if (used >= budget) throw new Error(`call budget of ${budget} spent`);
    used += 1;
    const hasBody = body !== undefined;
    const response = await fetchImpl(
      `${env.GITHUB_API_URL ?? "https://api.github.com"}${apiPath}`,
      {
        method,
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${env.GITHUB_TOKEN}`,
          "x-github-api-version": "2022-11-28",
          ...(hasBody && { "content-type": "application/json" }),
        },
        ...(hasBody && { body: JSON.stringify(body) }),
      },
    );
    if (response.status === 404 && method === "GET") return null;
    if (!response.ok) {
      throw Object.assign(
        new Error(`${method} ${apiPath.split("?")[0]}: HTTP ${response.status}`),
        { status: response.status },
      );
    }
    if (response.status === 204) return null;
    return apiPath.endsWith("/zip") ? Buffer.from(await response.arrayBuffer()) : response.json();
  };
  call.used = () => used;
  return call;
}
