async function readBoundedText(
  request: Request,
  maxBytes: number,
): Promise<{ readonly ok: boolean; readonly text: string }> {
  if (!request.body) {
    const rawText = await request.text();
    const ok = new TextEncoder().encode(rawText).byteLength <= maxBytes;
    return { ok, text: ok ? rawText : "" };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false, text: "" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

export async function readBoundedJsonObject(
  request: Request,
  maxBytes: number,
): Promise<{
  readonly ok: boolean;
  readonly value: unknown;
  readonly status: number;
  readonly error: string;
}> {
  const contentLenRaw = request.headers.get("content-length");
  if (contentLenRaw !== null) {
    const declared = Number.parseInt(contentLenRaw, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, value: null, status: 413, error: "Request payload too large" };
    }
  }
  const raw = await readBoundedText(request, maxBytes);
  if (!raw.ok) {
    return { ok: false, value: null, status: 413, error: "Request payload too large" };
  }
  try {
    const parsed: unknown = JSON.parse(raw.text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, value: null, status: 400, error: "Request body must be a JSON object" };
    }
    return { ok: true, value: parsed, status: 200, error: "" };
  } catch {
    return { ok: false, value: null, status: 400, error: "Malformed JSON request body" };
  }
}
