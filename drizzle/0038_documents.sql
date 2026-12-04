-- Documents vault: the original files behind the numbers. Imported PDF statements are kept
-- instead of thrown away after parsing, and anything else (tax forms, loan papers) can be
-- uploaded by hand. Only metadata lives here: the bytes are encrypted by the app
-- (DOCUMENT_ENCRYPTION_KEY) and written to a pluggable store (local disk or S3), addressed by
-- `storage_key`. See planning/features/documents.md.
--
-- `document_statements` is one row per account a statement PDF covers (a bank PDF can hold
-- checking + savings), with the period and the import batch it produced (NULL when the
-- import inserted nothing new: a re-import, or a balance-only statement).
--
-- Hand-written like 0005+ (the drizzle journal stops at 0004). Apply with:
--   npx tsx scripts/apply-sql.ts --pending
CREATE TABLE `documents` (
  `id` int AUTO_INCREMENT NOT NULL,
  `sha256` char(64) NOT NULL,
  `storage_backend` varchar(16) NOT NULL,
  `storage_key` varchar(255) NOT NULL,
  `wrapped_key` varchar(128) NOT NULL,
  `byte_size` int NOT NULL,
  `mime_type` varchar(64) NOT NULL,
  `original_filename` varchar(255) NOT NULL,
  `title` varchar(255) NOT NULL,
  `kind` varchar(16) NOT NULL DEFAULT 'other',
  `account_id` int NULL,
  `institution` varchar(64) NULL,
  `period_start` date NULL,
  `period_end` date NULL,
  `tax_year` smallint NULL,
  `notes` text NULL,
  `source` varchar(16) NOT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'stored',
  `created_at` timestamp DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_documents_sha256` (`sha256`),
  KEY `idx_documents_account` (`account_id`),
  KEY `idx_documents_period_end` (`period_end`),
  KEY `idx_documents_status` (`status`, `created_at`),
  CONSTRAINT `documents_account_id_fk` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
--> statement-breakpoint
CREATE TABLE `document_statements` (
  `id` int AUTO_INCREMENT NOT NULL,
  `document_id` int NOT NULL,
  `account_id` int NOT NULL,
  `import_batch_id` int NULL,
  `period_start` date NULL,
  `period_end` date NULL,
  `created_at` timestamp DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_docstmt_doc_acct` (`document_id`, `account_id`),
  KEY `idx_docstmt_acct` (`account_id`, `period_end`),
  KEY `idx_docstmt_batch` (`import_batch_id`),
  CONSTRAINT `docstmt_document_id_fk` FOREIGN KEY (`document_id`) REFERENCES `documents` (`id`) ON DELETE CASCADE,
  CONSTRAINT `docstmt_account_id_fk` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `docstmt_import_batch_id_fk` FOREIGN KEY (`import_batch_id`) REFERENCES `import_batches` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
