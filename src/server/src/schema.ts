import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const newsItems = sqliteTable("news_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // "world" = 新闻·国外 (overseas outlets only, foreign AI mixed in),
  // "china" = 新闻·国内 (domestic AI mixed in), "game" = 慢读 long-form.
  // "ai" is a legacy value from before the 2026-12-26 restructure; no new
  // rows use it, and listNews remaps surviving ones by language.
  section: text("section", { enum: ["world", "ai", "china", "game"] }).notNull(),
  rank: integer("rank").notNull(),
  titleOriginal: text("title_original").notNull(),
  summaryOriginal: text("summary_original").notNull().default(""),
  titleZh: text("title_zh").notNull(),
  summaryZh: text("summary_zh").notNull().default(""),
  whyImportant: text("why_important").notNull().default(""),
  detailZh: text("detail_zh"),
  // Original language of the source item ("en" | "zh"), recorded at ingest
  // from the feed. Null on rows saved before this column existed; those are
  // classified by detecting the script of the original title/summary.
  lang: text("lang", { enum: ["en", "zh"] }),
  // AI importance score 0-10 assigned at selection time. Null on rows saved
  // before scoring existed; the client treats those as unfiltered.
  score: real("score"),
  // JSON array of other outlets covering the same event:
  // [{ sourceName, titleOriginal, sourceUrl, angleZh }]. Mainly for the
  // world section; null/empty when no second outlet was found.
  perspectives: text("perspectives"),
  // JSON array of short Chinese topic tags, used for reading-memory matching.
  tags: text("tags"),
  // Original article image, copied into owned blob storage at refresh
  // (never hotlinked). image_url keeps the source URL for provenance and
  // dedupe; image_blob_key is what the client renders. Both null when the
  // article has no usable image — the UI falls back to text-cover layout.
  imageUrl: text("image_url"),
  imageBlobKey: text("image_blob_key"),
  sourceName: text("source_name").notNull(),
  sourceUrl: text("source_url").notNull(),
  publishedAt: integer("published_at", { mode: "timestamp_ms" }),
  fetchedAt: integer("fetched_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Favorites: a full snapshot of the story at收藏 time, keyed by source
// URL, so a favorited piece survives edition replacement — title, summary,
// original link, cached 详解 and its image blob all stay readable after
// the story leaves the current edition. section records where it came
// from: "china" 国内新闻 / "world" 国外新闻 / "game" 慢读.
export const favorites = sqliteTable("favorites", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceUrl: text("source_url").notNull().unique(),
  section: text("section", { enum: ["world", "china", "game"] }).notNull(),
  titleOriginal: text("title_original").notNull(),
  summaryOriginal: text("summary_original").notNull().default(""),
  titleZh: text("title_zh").notNull(),
  summaryZh: text("summary_zh").notNull().default(""),
  whyImportant: text("why_important").notNull().default(""),
  detailZh: text("detail_zh"),
  lang: text("lang", { enum: ["en", "zh"] }),
  perspectives: text("perspectives"),
  tags: text("tags"),
  imageUrl: text("image_url"),
  imageBlobKey: text("image_blob_key"),
  sourceName: text("source_name").notNull(),
  publishedAt: integer("published_at", { mode: "timestamp_ms" }),
  favoritedAt: integer("favorited_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Dedupe memory for pruned feed rows: the cumulative feed only keeps the
// last 7 days of stories (older rows are deleted at refresh so the page
// never grows sluggish), but a story that was already shown must never
// resurface as a fresh pick — 慢读 candidates reach back ~6 months, so
// without this a shown-but-unread piece could return a week later. When
// a feed row is pruned its URL + normalized title land here; selection
// excludes both. Tiny rows, pruned themselves past ~200 days.
export const seenStories = sqliteTable("seen_stories", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceUrl: text("source_url").notNull().unique(),
  titleKey: text("title_key").notNull().default(""),
  seenAt: integer("seen_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Reading memory: one row per story the reader interacted with, keyed by
// source URL so it survives edition replacement. action "detail"/"source"
// means really opened (shown dimmed as 已读); "dwell" means the story only
// sat on screen in the list — a very weak interest signal that never marks
// it read. Tags feed the "与你关注的主题相关" marking and selection boost.
export const readHistory = sqliteTable("read_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceUrl: text("source_url").notNull().unique(),
  titleZh: text("title_zh").notNull().default(""),
  section: text("section").notNull().default(""),
  tags: text("tags").notNull().default("[]"),
  action: text("action").notNull().default("detail"),
  readAt: integer("read_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
