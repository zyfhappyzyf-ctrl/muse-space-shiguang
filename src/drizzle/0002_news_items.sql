DROP TABLE entry_details;
--> statement-breakpoint
DROP TABLE entries;
--> statement-breakpoint
CREATE TABLE news_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  section TEXT NOT NULL,
  rank INTEGER NOT NULL,
  title_original TEXT NOT NULL,
  summary_original TEXT NOT NULL DEFAULT '',
  title_zh TEXT NOT NULL,
  summary_zh TEXT NOT NULL DEFAULT '',
  why_important TEXT NOT NULL DEFAULT '',
  source_name TEXT NOT NULL,
  source_url TEXT NOT NULL,
  published_at INTEGER,
  fetched_at INTEGER NOT NULL
);
