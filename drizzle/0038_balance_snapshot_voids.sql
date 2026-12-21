-- Balance snapshots are never deleted or overwritten any more: a wrong one is voided (soft
-- delete) and, when it was corrected, points at the row that replaced it. Every reader skips
-- rows with `voided_at` set. See planning/features/accounts-and-balances.md.
--
-- `replaced_by_id` has no foreign key on purpose: it is only ever set to a row that exists, and
-- rows are never deleted by the app.
--
-- The UPDATE labels rows bank sync wrote, which until now were only marked in `note`. Any other
-- row without a source stays NULL and reads as "unknown". No balance is changed.
--
-- Additive. Hand-written like 0005+. Apply with:
--   npx tsx scripts/apply-sql.ts --pending
ALTER TABLE `account_balances` ADD COLUMN `voided_at` timestamp NULL DEFAULT NULL;--> statement-breakpoint
ALTER TABLE `account_balances` ADD COLUMN `void_reason` varchar(255) NULL;--> statement-breakpoint
ALTER TABLE `account_balances` ADD COLUMN `replaced_by_id` int NULL;--> statement-breakpoint
ALTER TABLE `account_balances` ADD INDEX `idx_ab_replaced_by` (`replaced_by_id`);--> statement-breakpoint
UPDATE `account_balances` SET `source` = 'sync'
  WHERE `source` IS NULL AND `note` LIKE 'Synced from %';
