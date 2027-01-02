// @ts-check
/** @import { Request, RequestConfig } from "./types.ts" */

/** @param {RequestConfig} config @returns {Request} */
export function createRequest({ apiUrl, token }) {
  return async (route, accept = "application/vnd.github+json") => {
    const response = await fetch(`${apiUrl}${route}`, {
      headers: { accept, authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28" },
    });
    if (!response.ok) {
      const { status } = response;
      throw Object.assign(new Error(`HTTP ${status}`), { status });
    }
    return response;
  };
}
