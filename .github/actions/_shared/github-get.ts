const serverError = 500;
const blobDomains = [".blob.core.windows.net", ".githubusercontent.com"];
export const artifactRedirect = 302;
export const maxZipBytes = 1024 * 1024;
export class ArtifactError extends Error {}

export function discardBody(response: Response) {
  return response.body?.cancel().catch(() => undefined);
}

export async function getWithRetry(get: () => Promise<Response>) {
  const response = await get();
  if (response.status < serverError || response.headers.has("retry-after")) return response;
  await discardBody(response);
  return get();
}

function blobUrl(response: Response) {
  const target = URL.parse(response.headers.get("location") ?? "");
  if (
    target?.protocol !== "https:" ||
    target.username ||
    target.password ||
    target.port ||
    !blobDomains.some((suffix) => target.hostname.endsWith(suffix))
  )
    throw new ArtifactError("artifact-location");
  return target.href;
}

export async function downloadArtifactZip(
  response: Response,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  limit = maxZipBytes,
) {
  try {
    if (response.status === artifactRedirect) {
      await discardBody(response);
      const target = blobUrl(response);
      response = await getWithRetry(() =>
        fetchImpl(target, { redirect: "error", signal: AbortSignal.timeout(timeoutMs) }),
      );
    }
    if (!response.ok || !response.body) throw new ArtifactError("artifact-download");
    if (Number(response.headers.get("content-length")) > limit) {
      await discardBody(response);
      throw new ArtifactError("artifact-size");
    }
    let size = 0;
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > limit) throw new ArtifactError("artifact-size");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } catch (error) {
    if (error instanceof ArtifactError) throw error;
    throw new ArtifactError("artifact-download");
  }
}
