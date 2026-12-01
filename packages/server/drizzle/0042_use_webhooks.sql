CREATE TABLE `use_deliveries` (
	`id` text PRIMARY KEY NOT NULL,
	`use_id` text NOT NULL,
	`collection_id` text,
	`version_id` text,
	`semver` text,
	`bump_type` text,
	`event` text DEFAULT 'version.created' NOT NULL,
	`payload` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`response_code` integer,
	`error` text,
	`duration_ms` integer,
	`next_attempt_at` integer,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`delivered_at` integer,
	FOREIGN KEY (`use_id`) REFERENCES `uses`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `use_deliveries_use_idx` ON `use_deliveries` (`use_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `use_deliveries_version_idx` ON `use_deliveries` (`version_id`);--> statement-breakpoint
ALTER TABLE `uses` ADD `webhook_url` text;--> statement-breakpoint
ALTER TABLE `uses` ADD `webhook_secret` text;--> statement-breakpoint
ALTER TABLE `uses` ADD `webhook_enabled` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `uses` ADD `last_delivery_at` integer;