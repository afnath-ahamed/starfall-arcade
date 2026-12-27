ALTER TABLE scores ADD COLUMN difficulty TEXT NOT NULL DEFAULT 'classic';
--> statement-breakpoint
ALTER TABLE scores ADD COLUMN level_reached INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE scores ADD COLUMN comets_caught INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE scores ADD COLUMN stars_missed INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE scores ADD COLUMN shards_hit INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE scores ADD COLUMN powerups_collected INTEGER NOT NULL DEFAULT 0;
