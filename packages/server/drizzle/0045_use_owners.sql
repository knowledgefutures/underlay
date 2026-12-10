DROP INDEX `uses_managed_by_idx`;--> statement-breakpoint
ALTER TABLE `uses` DROP COLUMN `managed_by`;--> statement-breakpoint
ALTER TABLE `uses` DROP COLUMN `taken_over_at`;