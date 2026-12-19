-- Net-worth focus: a budget's savings lines can each fund a savings goal (the destinations the
-- "Grow net worth" mode sweeps the leftover into), and an emergency-fund goal sizes itself in
-- months of spending rather than a fixed amount. The app-wide focus itself lives in app_settings
-- (key `financial_focus`), which needs no migration. See planning/features/net-worth-focus.md.
--
-- Additive and nullable: existing lines and goals are unchanged. Hand-written like 0005+.
-- Apply with:
--   npx tsx scripts/apply-sql.ts --pending
ALTER TABLE `budget_lines`
  ADD COLUMN `goal_id` int NULL AFTER `account_id`,
  ADD KEY `idx_bl_goal` (`goal_id`),
  ADD CONSTRAINT `budget_lines_goal_id_fk` FOREIGN KEY (`goal_id`) REFERENCES `savings_goals` (`id`) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE `savings_goals`
  ADD COLUMN `target_months` decimal(4,1) NULL AFTER `target_amount`;
