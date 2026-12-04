CREATE TABLE `use_collections` (
	`use_id` text NOT NULL,
	`collection_id` text NOT NULL,
	`major` integer DEFAULT false NOT NULL,
	`minor` integer DEFAULT false NOT NULL,
	`patch` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	PRIMARY KEY(`use_id`, `collection_id`),
	FOREIGN KEY (`use_id`) REFERENCES `uses`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`collection_id`) REFERENCES `collections`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `use_collections_collection_idx` ON `use_collections` (`collection_id`);--> statement-breakpoint
CREATE TABLE `uses` (
	`id` text PRIMARY KEY NOT NULL,
	`made_by` text NOT NULL,
	`managed_by` text NOT NULL,
	`organization_id` text,
	`name` text NOT NULL,
	`description` text,
	`link` text,
	`image_url` text,
	`image_source` text,
	`social_image_checked_at` integer,
	`public` integer DEFAULT true NOT NULL,
	`declared_in` text DEFAULT 'form' NOT NULL,
	`taken_over_at` integer,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `uses_made_by_idx` ON `uses` (`made_by`);--> statement-breakpoint
CREATE INDEX `uses_managed_by_idx` ON `uses` (`managed_by`);--> statement-breakpoint
CREATE INDEX `uses_org_idx` ON `uses` (`organization_id`);--> statement-breakpoint
ALTER TABLE `organization` ADD `pinned_uses` text;