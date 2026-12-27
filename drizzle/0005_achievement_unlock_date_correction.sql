ALTER TABLE `achievements` ADD `date_corrected` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE INDEX `scores_difficulty_created_idx` ON `scores` (`difficulty`, `created_at`);
--> statement-breakpoint
CREATE INDEX `scores_created_idx` ON `scores` (`created_at`);
