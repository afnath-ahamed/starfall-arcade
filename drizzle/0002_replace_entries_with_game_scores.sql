DROP TABLE entry_details;
--> statement-breakpoint
DROP TABLE entries;
--> statement-breakpoint
CREATE TABLE scores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  score INTEGER NOT NULL,
  stars_caught INTEGER NOT NULL,
  best_combo INTEGER NOT NULL,
  duration_sec INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
