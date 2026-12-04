# Documents

The app can keep the original files behind your numbers. Every statement PDF you import on
`/import` is stored and linked to the accounts and transactions it produced. A documents page
for browsing and uploading things like 1099s or loan papers by hand is on the way
([design](../planning/features/documents.md)).

It is **off until you set `DOCUMENT_ENCRYPTION_KEY`**. Imports work the same either way.

## How files are protected

- **Encrypted before they're written anywhere.** Each file gets its own random key (AES-256-GCM),
  and that key is itself encrypted with `DOCUMENT_ENCRYPTION_KEY`. The disk or bucket only ever
  holds ciphertext under random names (`doc/<uuid>`), never your filenames.
- **The key isn't stored in the database.** A copy of the database alone can't open a file, and
  neither can a copy of the bucket alone.
- **Files only leave through the app.** `GET /api/documents/:id` checks your session, decrypts
  the file, verifies it against the SHA-256 hash recorded at upload, and sends it with
  `Cache-Control: no-store`. There are no public or presigned links.
- **Only PDF, PNG, JPEG and HEIC files are accepted**, checked by their contents rather than the
  file extension, up to 25 MB each.

> **Back up `DOCUMENT_ENCRYPTION_KEY`** (in a password manager). Without it, nobody can read
> the stored files, you included. Changing it makes every existing document unreadable.

## Setup

```bash
openssl rand -hex 32     # → DOCUMENT_ENCRYPTION_KEY in .env.local / .env.production
```

### Local storage (default)

Files go to `./data/documents` (git-ignored), or `/app/data/documents` in Docker. Both compose
files mount a volume there. You need to back that volume up yourself: `docker compose down -v`
deletes it.

### S3

```bash
DOCUMENT_STORAGE=s3
DOCUMENT_S3_BUCKET=my-finance-documents
DOCUMENT_S3_REGION=us-east-1
DOCUMENT_S3_PREFIX=documents/
AWS_ACCESS_KEY_ID=...        # or a profile / instance role
AWS_SECRET_ACCESS_KEY=...
```

1. Create a bucket used for nothing else. Leave **Block all public access** on, and set Object
   Ownership to **Bucket owner enforced** so ACLs are disabled.
2. Default encryption: SSE-S3 is enough, since files are already encrypted by the app. Use
   SSE-KMS if you want an audit trail.
3. Optional: turn on versioning so a deleted file can be recovered.
4. Create an IAM user (or role) that can only touch that prefix:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::my-finance-documents/documents/*"
    }
  ]
}
```

For S3-compatible stores (Cloudflare R2, MinIO, Backblaze B2), also set `DOCUMENT_S3_ENDPOINT`.

## What gets stored

- **Statement imports.** When a PDF is parsed, it's stored as *pending*. Committing the import
  confirms it and records which accounts, periods and import batches it covered. If you leave
  a preview without committing, its file is deleted a day later.
- **The same file twice** (same SHA-256) is stored once.
