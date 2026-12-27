ALTER TABLE news_items ADD COLUMN score real;
--> statement-breakpoint
ALTER TABLE news_items ADD COLUMN perspectives text;
--> statement-breakpoint
ALTER TABLE news_items ADD COLUMN tags text;
--> statement-breakpoint
CREATE TABLE read_history (
  id integer PRIMARY KEY AUTOINCREMENT,
  source_url text NOT NULL UNIQUE,
  title_zh text NOT NULL DEFAULT '',
  section text NOT NULL DEFAULT '',
  tags text NOT NULL DEFAULT '[]',
  action text NOT NULL DEFAULT 'detail',
  read_at integer NOT NULL
);
