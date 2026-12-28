import { signHmacInviteToken } from "./index.ts";

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const VALID_PNG_BASE64 = VALID_PNG_BYTES.toString("base64");

function createKvWithMetadata() {
  const store = new Map<
    string,
    {
      readonly value: string | ArrayBuffer | Uint8Array;
      readonly metadata?: Readonly<Record<string, string | number>> | undefined;
    }
  >();
  return {
    store,
    async get(key: string): Promise<string | null> {
      const entry = store.get(key);
      return typeof entry?.value === "string" ? entry.value : null;
    },
    async getWithMetadata(key: string) {
      const entry = store.get(key);
      if (!entry) return { value: null, metadata: null };
      const bytes =
        entry.value instanceof Uint8Array
          ? entry.value
          : typeof entry.value === "string"
            ? Buffer.from(entry.value)
            : new Uint8Array(entry.value);
      return { value: bytes, metadata: entry.metadata ?? null };
    },
    async put(
      key: string,
      value: string | ArrayBuffer | Uint8Array,
      options?: { readonly metadata?: Readonly<Record<string, string | number>> | undefined },
    ): Promise<void> {
      store.set(key, { value, metadata: options?.metadata });
    },
    async delete(key: string): Promise<void> {
      store.delete(key);
    },
  };
}

async function alphaInvite() {
  const nowMs = 1_800_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);
  const secret = "multi-repo-routing-secret-32-chars-min";
  const alphaTok = await signHmacInviteToken(
    { sub: "user-alpha", exp: nowSec + 600, repo: "acme/alpha", scope: "feedback" },
    secret,
  );
  return { nowMs, nowSec, secret, alphaTok };
}

export { alphaInvite, createKvWithMetadata, VALID_PNG_BASE64, VALID_PNG_BYTES };
