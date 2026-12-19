import { mkdir, readFile, rename, rm, writeFile } from "fs/promises";
import path from "path";

// Where encrypted document blobs live. Chosen by DOCUMENT_STORAGE:
//
//   local (default)  files under DOCUMENT_STORAGE_DIR (default ./data/documents)
//   s3               DOCUMENT_S3_BUCKET in DOCUMENT_S3_REGION, under DOCUMENT_S3_PREFIX;
//                    DOCUMENT_S3_ENDPOINT for S3-compatible stores (R2, MinIO, B2).
//                    Credentials come from the AWS default chain (AWS_ACCESS_KEY_ID /
//                    AWS_SECRET_ACCESS_KEY, a profile, or an instance role).
//
// Blobs are already encrypted (crypto.ts) before they get here, and keys are random
// (`doc/<uuid>`) — never a filename or anything derived from account data.

export type StorageBackend = "local" | "s3";

export interface DocumentStore {
  readonly backend: StorageBackend;
  put(key: string, blob: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
}

export function configuredBackend(): StorageBackend {
  const v = (process.env.DOCUMENT_STORAGE ?? "local").trim().toLowerCase();
  if (v === "local" || v === "s3") return v;
  throw new Error(`DOCUMENT_STORAGE must be "local" or "s3" (got "${v}").`);
}

/** A key is `doc/` + a UUID; anything else is refused so a bad row can't walk the filesystem. */
function checkKey(key: string): string {
  if (!/^doc\/[0-9a-f-]{36}$/.test(key)) throw new Error("Invalid document storage key");
  return key;
}

class LocalStore implements DocumentStore {
  readonly backend = "local" as const;
  constructor(private readonly root: string) {}

  private file(key: string): string {
    return path.join(this.root, `${checkKey(key)}.bin`);
  }

  async put(key: string, blob: Buffer): Promise<void> {
    const file = this.file(key);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    // Write then rename, so a crash mid-write never leaves a half file under the real name.
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, blob, { mode: 0o600 });
    await rename(tmp, file);
  }

  async get(key: string): Promise<Buffer> {
    return readFile(this.file(key));
  }

  async delete(key: string): Promise<void> {
    await rm(this.file(key), { force: true });
  }
}

class S3Store implements DocumentStore {
  readonly backend = "s3" as const;
  // Loaded lazily so installs on local storage never touch the AWS SDK.
  private client: Promise<import("@aws-sdk/client-s3").S3Client> | null = null;

  constructor(
    private readonly bucket: string,
    private readonly prefix: string,
    private readonly region: string | undefined,
    private readonly endpoint: string | undefined,
  ) {}

  private s3() {
    this.client ??= import("@aws-sdk/client-s3").then(
      ({ S3Client }) =>
        new S3Client({
          region: this.region,
          ...(this.endpoint && {
            endpoint: this.endpoint,
            forcePathStyle: true,
            // S3-compatible stores don't all accept the SDK's default checksum trailers.
            requestChecksumCalculation: "WHEN_REQUIRED" as const,
            responseChecksumValidation: "WHEN_REQUIRED" as const,
          }),
        }),
    );
    return this.client;
  }

  private objectKey(key: string): string {
    return `${this.prefix}${checkKey(key)}`;
  }

  async put(key: string, blob: Buffer): Promise<void> {
    const { PutObjectCommand } = await import("@aws-sdk/client-s3");
    await (await this.s3()).send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: this.objectKey(key),
        Body: blob,
        ContentType: "application/octet-stream",
        // Belt and braces on top of the app's own encryption. AWS only: MinIO without a KMS
        // refuses the header.
        ...(!this.endpoint && { ServerSideEncryption: "AES256" as const }),
      }),
    );
  }

  async get(key: string): Promise<Buffer> {
    const { GetObjectCommand } = await import("@aws-sdk/client-s3");
    const res = await (await this.s3()).send(
      new GetObjectCommand({ Bucket: this.bucket, Key: this.objectKey(key) }),
    );
    if (!res.Body) throw new Error("Document not found in storage");
    return Buffer.from(await res.Body.transformToByteArray());
  }

  async delete(key: string): Promise<void> {
    const { DeleteObjectCommand } = await import("@aws-sdk/client-s3");
    await (await this.s3()).send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: this.objectKey(key) }),
    );
  }
}

function normalizePrefix(p: string | undefined): string {
  const t = (p ?? "").trim().replace(/^\/+/, "");
  return t && !t.endsWith("/") ? `${t}/` : t;
}

/** The store for `backend` (a row's own backend when reading; the configured one when writing). */
export function documentStore(backend: StorageBackend = configuredBackend()): DocumentStore {
  if (backend === "s3") {
    const bucket = process.env.DOCUMENT_S3_BUCKET?.trim();
    if (!bucket) throw new Error("DOCUMENT_STORAGE=s3 needs DOCUMENT_S3_BUCKET. See .env.example.");
    return new S3Store(
      bucket,
      normalizePrefix(process.env.DOCUMENT_S3_PREFIX),
      process.env.DOCUMENT_S3_REGION?.trim() || process.env.AWS_REGION || undefined,
      process.env.DOCUMENT_S3_ENDPOINT?.trim() || undefined,
    );
  }
  const dir = process.env.DOCUMENT_STORAGE_DIR?.trim() || path.join(process.cwd(), "data", "documents");
  return new LocalStore(path.resolve(dir));
}
