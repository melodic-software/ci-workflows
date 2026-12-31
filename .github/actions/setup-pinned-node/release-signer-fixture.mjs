// Signs test releases in the OpenPGP format of RFC 9580 without gpg, whose agent needs a Unix socket.
//   node release-signer-fixture.mjs create FOLDER NAME   writes FOLDER/pubring.kbx and FOLDER/private.pem
//   node release-signer-fixture.mjs sign FOLDER FILE     writes FILE.sig
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const PACKET = { signature: 2, publicKey: 6, userId: 13 };
const SUBPACKET = { created: 2, issuer: 16, keyFlags: 27, issuerFingerprint: 33 };
const SIGNATURE = { file: 0x00, userId: 0x13 };
const EDDSA = 22;
const SHA256 = 8;
const ED25519_CURVE = Buffer.from("092b06010401da470f01", "hex");
const CERTIFY_AND_SIGN = Buffer.from([3]);
const CREATED = uint32(1_700_000_000);

function uint16(value) {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16BE(value);
  return bytes;
}

function uint32(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function integer(bytes) {
  const digits = bytes.subarray(bytes.findIndex((byte) => byte !== 0));
  return Buffer.concat([uint16(digits.length * 8 - (Math.clz32(digits[0]) - 24)), digits]);
}

const packet = (tag, body) =>
  Buffer.concat([Buffer.from([0xc0 | tag, 0xff]), uint32(body.length), body]);
const subpacket = (type, body) => Buffer.concat([Buffer.from([body.length + 1, type]), body]);

function describeKey(privateKey) {
  const point = crypto.createPublicKey(privateKey).export({ format: "der", type: "spki" });
  const body = Buffer.concat([
    Buffer.from([4]),
    CREATED,
    Buffer.from([EDDSA]),
    ED25519_CURVE,
    integer(Buffer.concat([Buffer.from([0x40]), point.subarray(-32)])),
  ]);
  const hashed = Buffer.concat([Buffer.from([0x99]), uint16(body.length), body]);
  return { body, hashed, fingerprint: crypto.createHash("sha1").update(hashed).digest() };
}

function makeSignature(privateKey, type, content, subpackets = []) {
  const { fingerprint } = describeKey(privateKey);
  const hashed = Buffer.concat([
    subpacket(SUBPACKET.issuerFingerprint, Buffer.concat([Buffer.from([4]), fingerprint])),
    subpacket(SUBPACKET.created, CREATED),
    ...subpackets,
  ]);
  const header = Buffer.concat([
    Buffer.from([4, type, EDDSA, SHA256]),
    uint16(hashed.length),
    hashed,
  ]);
  const digest = crypto
    .createHash("sha256")
    .update(Buffer.concat([content, header, Buffer.from([4, 0xff]), uint32(header.length)]))
    .digest();
  const signature = crypto.sign(null, digest, privateKey);
  const unhashed = subpacket(SUBPACKET.issuer, fingerprint.subarray(-8));
  return packet(
    PACKET.signature,
    Buffer.concat([
      header,
      uint16(unhashed.length),
      unhashed,
      digest.subarray(0, 2),
      integer(signature.subarray(0, 32)),
      integer(signature.subarray(32)),
    ]),
  );
}

function create(folder, name) {
  const { privateKey } = crypto.generateKeyPairSync("ed25519");
  const key = describeKey(privateKey);
  const userId = Buffer.from(`${name} <${name}@example.invalid>`);
  const certified = Buffer.concat([key.hashed, Buffer.from([0xb4]), uint32(userId.length), userId]);
  const flags = subpacket(SUBPACKET.keyFlags, CERTIFY_AND_SIGN);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(
    path.join(folder, "private.pem"),
    privateKey.export({ format: "pem", type: "pkcs8" }),
    { mode: 0o600 },
  );
  fs.writeFileSync(
    path.join(folder, "pubring.kbx"),
    Buffer.concat([
      packet(PACKET.publicKey, key.body),
      packet(PACKET.userId, userId),
      makeSignature(privateKey, SIGNATURE.userId, certified, [flags]),
    ]),
  );
}

function sign(folder, file) {
  const privateKey = crypto.createPrivateKey(fs.readFileSync(path.join(folder, "private.pem")));
  fs.writeFileSync(`${file}.sig`, makeSignature(privateKey, SIGNATURE.file, fs.readFileSync(file)));
}

const [command, folder, value] = process.argv.slice(2);
({ create, sign })[command](folder, value);
