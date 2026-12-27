const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

function pushUtf8CodePoint(bytes: number[], code: number): void {
  if (code < 0x80) {
    bytes.push(code);
  } else if (code < 0x800) {
    bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
  } else if (code < 0x10000) {
    bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  } else {
    bytes.push(
      0xf0 | (code >> 18),
      0x80 | ((code >> 12) & 0x3f),
      0x80 | ((code >> 6) & 0x3f),
      0x80 | (code & 0x3f),
    );
  }
}

function encodeUtf8(input: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        pushUtf8CodePoint(bytes, 0x10000 + (((code - 0xd800) << 10) | (next - 0xdc00)));
      } else {
        pushUtf8CodePoint(bytes, 0xfffd);
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      pushUtf8CodePoint(bytes, 0xfffd);
    } else {
      pushUtf8CodePoint(bytes, code);
    }
  }
  return Uint8Array.from(bytes);
}

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function padSha256Input(utf8Bytes: Uint8Array): Uint8Array {
  const bitLen = utf8Bytes.length * 8;
  const blockCount = Math.ceil((utf8Bytes.length + 9) / 64);
  const padded = new Uint8Array(blockCount * 64);
  padded.set(utf8Bytes, 0);
  padded[utf8Bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(padded.length - 8, highBits, false);
  view.setUint32(padded.length - 4, lowBits, false);
  return padded;
}

function wordAt(words: Uint32Array, index: number): number {
  return words[index] ?? 0;
}

function expandMessageSchedule(view: DataView, offset: number, words: Uint32Array): void {
  for (let i = 0; i < 16; i += 1) {
    words[i] = view.getUint32(offset + i * 4, false);
  }
  for (let i = 16; i < 64; i += 1) {
    const w15 = wordAt(words, i - 15);
    const w2 = wordAt(words, i - 2);
    const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
    const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
    words[i] = (wordAt(words, i - 16) + s0 + wordAt(words, i - 7) + s1) >>> 0;
  }
}

function compressBlock(
  view: DataView,
  offset: number,
  state: Uint32Array,
  words: Uint32Array,
): void {
  expandMessageSchedule(view, offset, words);
  let a = wordAt(state, 0);
  let b = wordAt(state, 1);
  let c = wordAt(state, 2);
  let d = wordAt(state, 3);
  let e = wordAt(state, 4);
  let f = wordAt(state, 5);
  let g = wordAt(state, 6);
  let h = wordAt(state, 7);

  for (let i = 0; i < 64; i += 1) {
    const bigS1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
    const ch = (e & f) ^ (~e & g);
    const temp1 = (h + bigS1 + ch + wordAt(SHA256_K, i) + wordAt(words, i)) >>> 0;
    const bigS0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const temp2 = (bigS0 + maj) >>> 0;

    h = g;
    g = f;
    f = e;
    e = (d + temp1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (temp1 + temp2) >>> 0;
  }

  for (const [i, word] of [a, b, c, d, e, f, g, h].entries()) {
    state[i] = (wordAt(state, i) + word) >>> 0;
  }
}

export function sha256Hex(input: string): string {
  const padded = padSha256Input(encodeUtf8(input));
  const view = new DataView(padded.buffer);
  const state = new Uint32Array(SHA256_INIT);
  const words = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    compressBlock(view, offset, state, words);
  }
  return Array.from(state, (word) => word.toString(16).padStart(8, "0")).join("");
}
