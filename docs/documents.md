# Documents

The app can keep the original files behind your numbers. Every statement PDF you import on
`/import` is stored and linked to the accounts and transactions it produced, and the
**Documents** page holds everything else you need on hand: 1099s, W-2s, loan papers, insurance
policies, receipts ([design](../planning/features/documents.md)).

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

## The Documents page

- **Upload many files at once.** Drop a folder's worth or pick several; they go up in batches and
  each one reports its own result, so one bad file never stops the rest.
- **A first guess for each file.** A statement one of the import parsers recognises gets its
  institution, period and account (when that account already exists); tax forms (1099, W-2,
  1098, 1095, 5498, 1040) get their type and tax year from the name or the page; other files are
  sorted by keywords (insurance, loan, receipt) or left as *Other*.
- **Review right after uploading.** The new files are listed with their type, account and year
  editable in place; select several to set those on all of them at once.
- **Browse** by year, type, account or a search over titles, filenames and institutions. A row
  opens a preview (PDFs and images) with its details, download and delete.
- Statements also show up on their account (Accounts and Debts pages), and a transaction imported
  from a stored statement has **View source statement** in its edit sheet.

Deleting a document removes the file for good; the transactions it produced stay.

## Statements you imported before Documents existed

**Documents → Attach past statements.** Drop the statement PDFs you already imported (a whole
folder is fine). Each file is matched to what its import wrote, and nothing is imported twice:

| Shown as | What it means | Default |
|---|---|---|
| Imported | Its transactions are in the app (same dedup hashes), or an import of the same filename holds the same rows | Attach to its import |
| Partly imported | Some of it is in the app | Attach (says how much is missing) |
| Account has this period | Not imported as a file, but the account has that period from bank sync or CSV | Store with the account |
| Never imported | Nothing in the app for it | **You choose**: store only, import it, or skip |
| Not a known statement | No import parser reads it | **You choose**: store or skip |
| Already in Documents | Nothing left to add | Nothing to do |

*Import it* takes the file to the Import page for the usual review; committing it there keeps
the PDF too. Files you don't decide on aren't kept. Apply works the matches out again from the
stored file on the server, so links never depend on what the browser sends.

## What gets stored

- **Statement imports.** When a PDF is parsed, it's stored as *pending*. Committing the import
  confirms it and records which accounts, periods and import batches it covered. If you leave
  a preview without committing, its file is deleted a day later.
- **The same file twice** (same SHA-256) is stored once.
