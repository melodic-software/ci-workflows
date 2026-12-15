/**
 * `POST /settings` for the loopback dashboard: switches collection on or off, changes
 * the poll interval, or returns to configured defaults. Accepts only small form posts
 * from the dashboard's own origin; the daemon validates and persists the change.
 */

import type http from "node:http";

export interface CollectionSettingsChange {
  readonly enabled?: boolean;
  readonly pollIntervalMs?: number;
  readonly reset?: boolean;
}

const MAX_BODY_BYTES = 2048;
const FORM_TYPE = "application/x-www-form-urlencoded";

/** Parse the dashboard's collection form; throws `RangeError` on an invalid field. */
export function parseSettingsForm(body: string): CollectionSettingsChange {
  const form = new URLSearchParams(body);
  if (form.get("reset") === "1") return Object.freeze({ reset: true });
  const enabled = form.get("enabled");
  const interval = form.get("interval");
  if (enabled !== null && enabled !== "on" && enabled !== "off") {
    throw new RangeError('enabled must be "on" or "off"');
  }
  if (interval !== null && !/^\d{1,5}$/u.test(interval)) {
    throw new RangeError("interval must be whole seconds");
  }
  if (enabled === null && interval === null) {
    throw new RangeError("no collection setting given");
  }
  return Object.freeze({
    ...(enabled !== null ? { enabled: enabled === "on" } : {}),
    ...(interval !== null ? { pollIntervalMs: Number(interval) * 1000 } : {}),
  });
}

/** Keep redirects on this server: a single-slash relative path of visible ASCII. */
export function safeReturnPath(raw: string | null): string {
  return raw && /^\/(?![/\\])[\x21-\x7e]*$/u.test(raw) && !raw.includes("\\")
    ? raw
    : "/";
}

/**
 * Refuse cross-site posts: browsers send `Origin` (and `Sec-Fetch-Site`) on every
 * POST, so a page on another origin cannot pass. Clients that send neither header
 * are local processes, which already share this machine's trust boundary.
 */
export function isSameOriginPost(
  headers: http.IncomingHttpHeaders,
  port: number,
): boolean {
  const origin = headers.origin?.toLowerCase();
  if (
    origin !== undefined &&
    origin !== `http://127.0.0.1:${port}` &&
    origin !== `http://localhost:${port}`
  ) {
    return false;
  }
  const site = headers["sec-fetch-site"];
  return site === undefined || site === "same-origin";
}

export interface SettingsPostOptions {
  readonly port: number;
  readonly apply: (change: CollectionSettingsChange) => void;
  readonly sendJson: (statusCode: number, error: string) => void;
  readonly redirect: (location: string) => void;
}

/** Handle one `POST /settings` request end to end. */
export function handleSettingsPost(
  req: http.IncomingMessage,
  options: SettingsPostOptions,
): void {
  if (!isSameOriginPost(req.headers, options.port)) {
    req.resume();
    options.sendJson(403, "Forbidden (cross-origin settings change)");
    return;
  }
  const type = (req.headers["content-type"] ?? "").split(";")[0]?.trim();
  if (type?.toLowerCase() !== FORM_TYPE) {
    req.resume();
    options.sendJson(415, `Unsupported Media Type (use ${FORM_TYPE})`);
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  req.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  });
  req.on("end", () => {
    if (size > MAX_BODY_BYTES) {
      options.sendJson(413, "Payload Too Large");
      return;
    }
    const body = Buffer.concat(chunks).toString("utf8");
    try {
      options.apply(parseSettingsForm(body));
    } catch (error) {
      options.sendJson(
        error instanceof RangeError ? 400 : 500,
        error instanceof Error ? error.message : String(error),
      );
      return;
    }
    options.redirect(safeReturnPath(new URLSearchParams(body).get("return")));
  });
}
