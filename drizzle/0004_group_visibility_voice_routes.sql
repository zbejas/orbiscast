CREATE TABLE `iptv_group_visibility` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`source_id` integer NOT NULL,
	`group_title` text NOT NULL,
	`visible` integer DEFAULT false NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`source_id`) REFERENCES `iptv_sources`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `iptv_group_visibility_source_group_idx` ON `iptv_group_visibility` (`source_id`,`group_title`);--> statement-breakpoint
CREATE INDEX `iptv_group_visibility_source_idx` ON `iptv_group_visibility` (`source_id`);--> statement-breakpoint
ALTER TABLE `discord_guild_settings` ADD `voice_routes` text DEFAULT '{}' NOT NULL;