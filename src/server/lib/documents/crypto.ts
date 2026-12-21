import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";

// Documents at rest: envelope encryption. Every file gets its own random 32-byte data key;
// the file is AES-256-GCM encrypted under it, and the data key itself is encrypted (wrapped)
// under DOCUMENT_ENCRYPTION_KEY and kept in the `documents` row. The store — a disk volume or
// an S3 bucket — only ever holds ciphertext, so a leaked bucket alone reveals nothing, and a
// leaked database alone holds no file contents.
//
// Blob layout (what the store holds):   "PFD1" ‖ iv[12] ‖ tag[16] ‖ ciphertext
// Wrapped key (base64, in the DB row):  iv[12] ‖ tag[16] ‖ encrypted data key[32]

const ALG = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAGIC = Buffer.from("PFD1");

export const DOCUMENT_KEY_ENV = "DOCUMENT_ENCRYPTION_KEY";

function masterKey(): Buffer {
  const hex = process.env[DOCUMENT_KEY_ENV];
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(
      `${DOCUMENT_KEY_ENV} must be 32 bytes as hex (openssl rand -hex 32). See .env.example.`,
    );
  }
  return Buffer.from(hex, "hex");
}

/** True when DOCUMENT_ENCRYPTION_KEY is set and well-formed — document storage is off without it. */
export function hasDocumentKey(): boolean {
  try {
    masterKey();
    return true;
  } catch {
    return false;
  }
}

function seal(key: Buffer, plain: Buffer): { iv: Buffer; tag: Buffer; ct: Buffer } {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALG, key, iv);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), ct };
}

function open(key: Buffer, iv: Buffer, tag: Buffer, ct: Buffer): Buffer {
  const decipher = createDecipheriv(ALG, key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Encrypt one file. Returns the blob for the store and the wrapped key for the DB row. */
export function encryptDocument(plain: Uint8Array): { blob: Buffer; wrappedKey: string } {
  const dataKey = randomBytes(32);
  const body = seal(dataKey, Buffer.from(plain));
  const wrapped = seal(masterKey(), dataKey);
  return {
    blob: Buffer.concat([MAGIC, body.iv, body.tag, body.ct]),
    wrappedKey: Buffer.concat([wrapped.iv, wrapped.tag, wrapped.ct]).toString("base64"),
  };
}

/** Decrypt a blob from the store with its row's wrapped key. Throws if either was tampered with. */
export function decryptDocument(blob: Uint8Array, wrappedKey: string): Buffer {
  const w = Buffer.from(wrappedKey, "base64");
  if (w.length !== IV_BYTES + TAG_BYTES + 32) throw new Error("Corrupt document key");
  const dataKey = open(
    masterKey(),
    w.subarray(0, IV_BYTES),
    w.subarray(IV_BYTES, IV_BYTES + TAG_BYTES),
    w.subarray(IV_BYTES + TAG_BYTES),
  );
  const b = Buffer.from(blob);
  const head = MAGIC.length;
  if (b.length < head + IV_BYTES + TAG_BYTES || !b.subarray(0, head).equals(MAGIC)) {
    throw new Error("Not an encrypted document");
  }
  return open(
    dataKey,
    b.subarray(head, head + IV_BYTES),
    b.subarray(head + IV_BYTES, head + IV_BYTES + TAG_BYTES),
    b.subarray(head + IV_BYTES + TAG_BYTES),
  );
}
