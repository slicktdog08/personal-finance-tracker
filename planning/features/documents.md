# Documents vault

Status: **built** in three phases: storage + encryption + store-on-import; `/documents` with multi-file upload; backfill of already-imported statements.

Decisions (2026-11-29): the owner's install uses S3; `DOCUMENT_ENCRYPTION_KEY` is a required env
var (document storage is off until it's set, never auto-generated); backfill asks per file about
statements that match no existing import; manual upload takes many files at once. Phases:
1. storage + encryption + store-on-import + download route · 2. `/documents` page + multi-file
upload · 3. backfill.

Keep the original files behind the numbers: every imported PDF statement, plus anything uploaded
by hand (1099s, W-2s, loan papers, closing statements). Today statement PDFs are parsed and
thrown away; only `import_batches.filename` survives.

## Goals

1. Every PDF committed on `/import` is stored, linked to the import batches (and so the
   transactions) it produced.
2. A `/documents` page: browse by year, account, kind; search; view/download; upload by hand.
3. A one-time **backfill**: re-drop the folder of statements that were already imported. The app
   recognises which imports each file produced and stores it, without importing anything twice.
4. Works for a self-hoster with zero cloud accounts, and scales to S3 with a few env vars.

## Where the bytes live

Metadata goes in MySQL; the file bytes go to a pluggable store. Not in MySQL: a few hundred
statements is 100–300 MB that would ride along in every dump, restore and `mysqldump` backup, and
a shared 5.7 server's `max_allowed_packet` caps single rows.

| `DOCUMENT_STORAGE` | Where | Who it's for |
|---|---|---|
| `local` (default) | `DOCUMENT_STORAGE_DIR`, default `./data/documents`; a named volume in the compose files | Self-host, dev, demo |
| `s3` | `DOCUMENT_S3_BUCKET`, `DOCUMENT_S3_REGION`, optional `DOCUMENT_S3_PREFIX`, `DOCUMENT_S3_ENDPOINT` (R2/MinIO/B2) | Hosted installs |

Credentials for S3 come from the AWS default chain (env `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`,
instance role, etc.) — nothing app-specific. Interface: `put(key, bytes)`, `get(key)`,
`delete(key)`, `exists(key)`; keys are random (`doc/<uuid>`), never the filename or anything
derived from account data.

## Security

- **Encrypted by the app before it leaves the process**, whatever the backend: AES-256-GCM with
  a per-file random data key, wrapped by `DOCUMENT_ENCRYPTION_KEY` (32-byte hex). The store only
  ever sees ciphertext, so a leaked bucket or volume is useless without the key. Same pattern as
  `SYNC_TOKEN_ENCRYPTION_KEY` (`src/server/lib/sync/crypto.ts`).
- The key never goes in the DB alongside the files' metadata. **Losing it loses every document**
  — docs and the setup skill say to back it up with the password manager.
- No direct links to the store (no public bucket, no presigned URLs). Every view/download goes
  through `GET /api/documents/:id`, which runs `requireSession`, decrypts, and streams with
  `Content-Disposition`, `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`.
- S3 setup doc: Block Public Access on, bucket-owner-enforced ownership, SSE-S3 or SSE-KMS as
  belt-and-braces, a least-privilege IAM policy scoped to the prefix, versioning optional.
- Uploads: PDF / PNG / JPEG / HEIC only, sniffed by magic bytes (not the extension), size cap
  25 MB to match the import limit.
- SHA-256 of the plaintext is stored for dedup and integrity; it is checked on every read.
- Demo mode: `local` store in a throwaway dir, wiped with the rest of the demo data.

## Data model (migration 0037)

```
documents
  id, sha256 (unique), storage_key, storage_backend, byte_size, mime_type,
  original_filename, title, kind, -- statement | tax | loan | insurance | receipt | other
  account_id (nullable FK, SET NULL), period_start, period_end, tax_year (nullable),
  institution, notes, source,     -- import | upload | backfill
  wrapped_key (encrypted data key), created_at, updated_at

document_import_batches            -- one PDF can cover several accounts → several batches
  document_id FK CASCADE, import_batch_id FK CASCADE, PK(both)
```

`import_batches` stays as is. From a transaction: `importBatchId → document_import_batches →
documents` gives "View statement".

## Flows

**Import (going forward).** The wizard already sends the PDF bytes to `parsePdfStatements`. The
commit step today gets only parsed rows, so either (a) parse stores the file *pending* and hands
back a `documentId` that commit confirms, or (b) commit re-sends the bytes. Plan: (a) — parse
writes the encrypted file and a `documents` row with `source = 'import'` and no batches; commit
links the batches it creates; a sweep deletes unlinked import documents older than a day
(abandoned previews). Same sha256 already stored → reuse that document.

**Manual upload (multi-file).** `/documents` → drop or pick any number of files at once (same
client-side batching as the import wizard: ~10 files / 12 MB per action call). Each file gets a
row in a review table with kind, account, year/period and title; a "set for all selected" bar
fills those in bulk. PDF statements a parser recognises get account + period + kind filled in
automatically; the rest default to the file's name and `other`. Upload progress per file;
a failure on one file never blocks the others.

**Backfill.** `/documents` → "Attach statements you already imported". Drop the whole folder
(the wizard's batching, up to a few hundred files). For each file:

1. Parse it with the same registry (no commit).
2. Hash its rows with `hashRows` and look up `transactions.dedup_hash` → the `import_batch_id`s
   those rows landed in. That's an exact match even when filenames repeat across years. Fallbacks:
   an import batch of the same filename inside the period whose rows (date, amount, direction)
   are this statement's (a tie between batches is not guessed); a statement balance snapshot at
   the closing date (balance-only statements); the account already has the period from another
   source ("covered"). Logic: `src/server/lib/documents/backfill.ts`.
3. Show a review list: **Imported / Partly imported** (attach) · **Account has this period**
   (store with the account) · **Already in Documents** · **Never imported** and **Unrecognized**
   wait for the user (store only, send to `/import` via `src/lib/import-handoff.ts`, or skip).
4. Store + link on confirm. Nothing touches `transactions` or balances.

## UI

- `/documents`: list grouped by year, filters for kind / account / institution, search on
  title + filename; a row opens an inline PDF viewer (sheet on mobile).
- Account card: "Statements" list. Transaction row/detail: "View statement" when its batch has a
  document. Import history: a file icon on batches that have one.
- Settings → Documents: backend in use, count + total size, key-present check.

## Open questions

- Store image scans as-is, or convert to PDF? (Plan: as-is.)
- Retention/deletion: delete removes the file and the row; batches and transactions stay.
- MCP: expose `list_documents` (metadata only) to the advisor? Never the contents.
