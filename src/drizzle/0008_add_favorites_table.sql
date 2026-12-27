CREATE TABLE favorites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_url TEXT NOT NULL UNIQUE,
  section TEXT NOT NULL,
  title_original TEXT NOT NULL,
  summary_original TEXT NOT NULL DEFAULT '',
  title_zh TEXT NOT NULL,
  summary_zh TEXT NOT NULL DEFAULT '',
  why_important TEXT NOT NULL DEFAULT '',
  detail_zh TEXT,
  lang TEXT,
  perspectives TEXT,
  tags TEXT,
  image_url TEXT,
  image_blob_key TEXT,
  source_name TEXT NOT NULL,
  published_at INTEGER,
  favorited_at INTEGER NOT NULL
);
