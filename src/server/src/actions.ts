import {
  defineAction,
  refreshData,
  refreshStatus,
  refreshStatusSchema,
  z,
  type ActionsModule,
  type Ctx,
} from "@hatch/space-sdk";
import { and, asc, desc, eq, gte, isNull, lt } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";

const REFRESH_KEY = "news-edition";
// Cumulative feed retention: each section （国内新闻 / 国外新闻 / 慢读）
// keeps only the last 7 days (~70 stories per section), older rows are
// pruned at refresh and never sent to the page, so the feed cannot grow
// sluggish as days accumulate. 收藏 snapshots are exempt and never
// pruned. Pruned stories leave a dedupe trace in seen_stories so they
// cannot resurface as fresh picks (see schema).
const FEED_RETENTION_MS = 7 * 24 * 3600_000;
const SEEN_RETENTION_MS = 200 * 24 * 3600_000;

// Normalized title for same-story matching across tweaked URLs.
const titleKey = (t: string) =>
  t.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "").slice(0, 60);
// Two top-level boards: 新闻 (china 国内 / world 国外, AI mixed into both by
// origin and tilted by reading interest) and 慢读 ("game", long-form).
// The old standalone AI section and front page are gone.
type Section = "world" | "china" | "game";

interface Feed {
  section: Section;
  source: string;
  url: string;
  lang: "en" | "zh";
  kind?: "rss" | "zhihu-daily";
}

// 新闻·国外: overseas outlets' own feeds only, original English kept
// verbatim. Foreign AI coverage (Verge / MIT Tech Review) mixes into this
// pool; how much of it surfaces follows the reader's interest profile.
const FEEDS: Feed[] = [
  { section: "world", source: "BBC News", url: "https://feeds.bbci.co.uk/news/world/rss.xml", lang: "en" },
  { section: "world", source: "The Guardian", url: "https://www.theguardian.com/world/rss", lang: "en" },
  { section: "world", source: "NPR", url: "https://feeds.npr.org/1004/rss.xml", lang: "en" },
  { section: "world", source: "Al Jazeera", url: "https://www.aljazeera.com/xml/rss/all.xml", lang: "en" },
  { section: "world", source: "DW", url: "https://rss.dw.com/rdf/rss-en-world", lang: "en" },
  { section: "world", source: "The Verge", url: "https://www.theverge.com/rss/ai-artificial-intelligence/index.xml", lang: "en" },
  { section: "world", source: "MIT Technology Review", url: "https://www.technologyreview.com/topic/artificial-intelligence/feed", lang: "en" },
  // 新闻·国内: domestic outlets, with domestic AI coverage （量子位） mixed in.
  { section: "china", source: "量子位", url: "https://www.qbitai.com/feed", lang: "zh" },
  { section: "china", source: "中新网", url: "https://www.chinanews.com.cn/rss/scroll-news.xml", lang: "zh" },
  { section: "china", source: "虎嗅", url: "https://www.huxiu.com/rss/0.xml", lang: "zh" },
  { section: "china", source: "IT之家", url: "https://www.ithome.com/rss/", lang: "zh" },
  // 慢读 (section key "game" kept for stored rows): long-form reading, not
  // news. Domestic long-form outlets supply ~70% of the picks, overseas
  // feature/longform outlets ~30%; the quota is enforced in selectSlow.
  { section: "game", source: "机核", url: "https://www.gcores.com/rss", lang: "zh" },
  { section: "game", source: "触乐", url: "https://www.chuapp.com/feed", lang: "zh" },
  { section: "game", source: "少数派", url: "https://sspai.com/feed", lang: "zh" },
  { section: "game", source: "爱范儿", url: "https://www.ifanr.com/feed", lang: "zh" },
  { section: "game", source: "知乎日报", url: "https://daily.zhihu.com/api/4/news/latest", lang: "zh", kind: "zhihu-daily" },
  { section: "game", source: "虎嗅", url: "https://www.huxiu.com/rss/0.xml", lang: "zh" },
  { section: "game", source: "钛媒体", url: "https://www.tmtpost.com/rss.xml", lang: "zh" },
  { section: "game", source: "Eurogamer", url: "https://www.eurogamer.net/feed/features", lang: "en" },
  { section: "game", source: "Anime News Network", url: "https://www.animenewsnetwork.com/feature/rss.xml", lang: "en" },
  { section: "game", source: "Rest of World", url: "https://restofworld.org/feed/latest/", lang: "en" },
  { section: "game", source: "Atlas Obscura", url: "https://www.atlasobscura.com/feeds/latest", lang: "en" },
  { section: "game", source: "Longreads", url: "https://longreads.com/feed/", lang: "en" },
  { section: "game", source: "Aeon", url: "https://aeon.co/feed.rss", lang: "en" },
  { section: "game", source: "The Verge", url: "https://www.theverge.com/rss/features/index.xml", lang: "en" },
  { section: "game", source: "Kotaku", url: "https://kotaku.com/rss", lang: "en" },
  { section: "game", source: "Rock Paper Shotgun", url: "https://www.rockpapershotgun.com/feed", lang: "en" },
  { section: "game", source: "The Marginalian", url: "https://www.themarginalian.org/feed/", lang: "en" },
];

interface Candidate {
  section: Section;
  source: string;
  lang: "en" | "zh";
  title: string;
  summary: string;
  url: string;
  publishedAt: Date | null;
  // Lead image from the feed (media:content/thumbnail, enclosure, or the
  // first real <img> in the body), null when the feed carries none. Picks
  // with an image are preferred at equal quality; imageless picks get an
  // og:image lookup, and failing that render as text covers.
  imageUrl: string | null;
}

interface Perspective {
  sourceName: string;
  titleOriginal: string;
  sourceUrl: string;
  angleZh: string;
}

interface EditionItem {
  section: Section;
  rank: number;
  lang: "en" | "zh";
  // Cached 展开详解 carried over when the same story survives into the new
  // edition (or a whole section falls back to the previous edition), so it
  // never has to be regenerated.
  detailZh: string | null;
  titleOriginal: string;
  summaryOriginal: string;
  titleZh: string;
  summaryZh: string;
  whyImportant: string;
  score: number;
  perspectives: string | null;
  tags: string;
  imageUrl: string | null;
  imageBlobKey: string | null;
  sourceName: string;
  sourceUrl: string;
  publishedAt: Date | null;
}

const itemSchema = z.object({
  id: z.number(),
  section: z.enum(["world", "china", "game"]),
  rank: z.number(),
  titleOriginal: z.string(),
  summaryOriginal: z.string(),
  titleZh: z.string(),
  summaryZh: z.string(),
  whyImportant: z.string(),
  detailZh: z.string().nullable(),
  lang: z.enum(["en", "zh"]).nullable(),
  // True when the original is not Chinese, in any section: those items get
  // the 展开详解 long summary. Chinese-original items do not.
  hasDetail: z.boolean(),
  // Owned copy of the article's lead image (blob URL), null when the
  // article has no usable image — the UI renders a text cover instead.
  imageUrl: z.string().nullable(),
  // Other outlets covering the same event, with each one's emphasis.
  perspectives: z.array(
    z.object({
      sourceName: z.string(),
      titleOriginal: z.string(),
      sourceUrl: z.string(),
      angleZh: z.string(),
    }),
  ),
  tags: z.array(z.string()),
  // Reading memory: the reader already opened this story (detail or source).
  read: z.boolean(),
  // A topic tag the reader has read about before, when this unread story
  // matches it; null otherwise.
  relatedTag: z.string().nullable(),
  sourceName: z.string(),
  sourceUrl: z.string(),
  publishedAt: z.string().nullable(),
  // When this story entered the feed (its edition's refresh time). The
  // feed is cumulative: each day's picks land on top, older days stay
  // below under a date divider. Null for 收藏 snapshots.
  editionAt: z.string().nullable(),
  // 收藏 state: favoritedAt is when the reader saved it, null if not saved.
  favorited: z.boolean(),
  favoritedAt: z.string().nullable(),
});

interface StoryRow {
  id: number;
  section: string;
  titleOriginal: string;
  summaryOriginal: string;
  titleZh: string;
  summaryZh: string;
  whyImportant: string;
  detailZh: string | null;
  lang: "en" | "zh" | null;
  perspectives: string | null;
  tags: string | null;
  imageBlobKey: string | null;
  sourceName: string;
  sourceUrl: string;
  publishedAt: Date | null;
  fetchedAt?: Date | null;
}

// Legacy "ai" rows (pre-restructure edition) fold into 国内/国外 by language.
function normalizeSection(row: { section: string; lang: "en" | "zh" | null }): Section {
  if (row.section === "ai") return row.lang === "zh" ? "china" : "world";
  return row.section as Section;
}

async function toClientItem(
  ctx: Ctx,
  r: StoryRow,
  opts: { rank: number; read: boolean; interestTags: string[]; favoritedAt: Date | null },
) {
  const tags = parseTags(r.tags);
  const section = normalizeSection(r);
  return {
    id: r.id,
    section,
    rank: opts.rank,
    titleOriginal: r.titleOriginal,
    summaryOriginal: r.summaryOriginal,
    titleZh: r.titleZh,
    summaryZh: r.summaryZh,
    whyImportant: r.whyImportant,
    detailZh: r.detailZh,
    lang: r.lang,
    // 慢读 long-form always offers 展开详解 (Chinese originals too);
    // elsewhere only non-Chinese originals do.
    hasDetail: section === "game" || detailAvailable(r),
    imageUrl: r.imageBlobKey
      ? await ctx.blobs.getUrl(r.imageBlobKey).catch(() => null)
      : null,
    perspectives: parsePerspectives(r.perspectives),
    tags,
    read: opts.read,
    relatedTag: opts.read
      ? null
      : (tags.find((t) => opts.interestTags.includes(t)) ?? null),
    sourceName: r.sourceName,
    sourceUrl: r.sourceUrl,
    publishedAt: r.publishedAt ? r.publishedAt.toISOString() : null,
    editionAt: r.fetchedAt ? r.fetchedAt.toISOString() : null,
    favorited: opts.favoritedAt !== null,
    favoritedAt: opts.favoritedAt ? opts.favoritedAt.toISOString() : null,
  };
}

async function readUrlSet(ctx: Ctx): Promise<Set<string>> {
  const db = ctx.db<typeof schema>();
  const history = await db
    .select()
    .from(schema.readHistory)
    .orderBy(desc(schema.readHistory.readAt))
    .limit(200);
  // Only a real open counts as read: 展开详解 or 原文链接. A "dwell" row
  // (the story merely sat on screen in the list) is a weak interest
  // signal only and must never dim the story as 已读.
  return new Set(
    history
      .filter((h) => h.action === "detail" || h.action === "source")
      .map((h) => h.sourceUrl),
  );
}

export const Actions = {
  listNews: defineAction({
    description:
      "Lists the cumulative feed （新闻国内/国外 + 慢读） newest edition first, previous days retained below for the last 7 days per section, with refresh status.",
    request: z.object({}),
    response: z.object({ items: z.array(itemSchema), status: refreshStatusSchema }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      // Cumulative feed: today's picks on top, previous days below in
      // edition order, but only the last 7 days per section (~70 each,
      // 210 total) so the page stays light however long it runs. Rows
      // older than that are pruned at refresh; filtering here too keeps
      // the bound even if refreshes stall for a while. 收藏 is separate
      // and unaffected.
      const rows = await db
        .select()
        .from(schema.newsItems)
        .where(gte(schema.newsItems.fetchedAt, new Date(Date.now() - FEED_RETENTION_MS)))
        .orderBy(desc(schema.newsItems.fetchedAt), asc(schema.newsItems.rank))
        .limit(300);
      const history = await db
        .select()
        .from(schema.readHistory)
        .orderBy(desc(schema.readHistory.readAt))
        .limit(200);
      const readUrls = new Set(
        history
          .filter((h) => h.action === "detail" || h.action === "source")
          .map((h) => h.sourceUrl),
      );
      // Separate interest profiles: news reading steers the news mix,
      // 慢读 reading steers 慢读； each counts half toward the other.
      // 收藏 counts too, as the strongest signal (see interestProfile).
      const favRows = await db.select().from(schema.favorites);
      const newsTags = interestProfile(history, favRows, "news").map((t) => t.tag);
      const slowTags = interestProfile(history, favRows, "slow").map((t) => t.tag);
      const favAt = new Map(favRows.map((f) => [f.sourceUrl, f.favoritedAt]));
      const items = await Promise.all(
        rows.map((r) =>
          toClientItem(ctx, r, {
            rank: r.rank,
            read: readUrls.has(r.sourceUrl),
            interestTags: normalizeSection(r) === "game" ? slowTags : newsTags,
            favoritedAt: favAt.get(r.sourceUrl) ?? null,
          }),
        ),
      );
      return {
        items,
        status: await refreshStatus(ctx, REFRESH_KEY),
      };
    },
  }),

  listFavorites: defineAction({
    description:
      "Lists saved stories （收藏） newest first, each tagged with where it came from （国内新闻/国外新闻/慢读）; snapshots survive edition replacement.",
    request: z.object({}),
    response: z.object({ items: z.array(itemSchema) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.favorites)
        .orderBy(desc(schema.favorites.favoritedAt), desc(schema.favorites.id));
      const readUrls = await readUrlSet(ctx);
      const items = await Promise.all(
        rows.map((r, i) =>
          toClientItem(ctx, r, {
            rank: i,
            read: readUrls.has(r.sourceUrl),
            interestTags: [],
            favoritedAt: r.favoritedAt,
          }),
        ),
      );
      return { items };
    },
  }),

  toggleFavorite: defineAction({
    description:
      "收藏 or un-收藏 a story by source URL: saving snapshots the whole story so it stays readable after the edition moves on; saving again removes it.",
    request: z.object({ sourceUrl: z.string().min(1) }),
    response: z.object({ favorited: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select()
        .from(schema.favorites)
        .where(eq(schema.favorites.sourceUrl, args.sourceUrl))
        .limit(1);
      const saved = existing[0];
      if (saved) {
        await db
          .delete(schema.favorites)
          .where(eq(schema.favorites.sourceUrl, args.sourceUrl));
        // Release the image blob only when nothing else references it
        // (the current edition may still show the same story).
        if (saved.imageBlobKey) {
          const inEdition = await db
            .select()
            .from(schema.newsItems)
            .where(eq(schema.newsItems.imageBlobKey, saved.imageBlobKey))
            .limit(1);
          const inFavorites = await db
            .select()
            .from(schema.favorites)
            .where(eq(schema.favorites.imageBlobKey, saved.imageBlobKey))
            .limit(1);
          if (inEdition.length === 0 && inFavorites.length === 0) {
            await ctx.blobs.delete(saved.imageBlobKey).catch(() => {});
          }
        }
        ctx.invalidateQueries();
        return { favorited: false };
      }
      const rows = await db
        .select()
        .from(schema.newsItems)
        .where(eq(schema.newsItems.sourceUrl, args.sourceUrl))
        .limit(1);
      const item = rows[0];
      if (!item) throw new Error("这条已经更新掉了，没法收藏，刷新页面再试。");
      await db.insert(schema.favorites).values({
        sourceUrl: item.sourceUrl,
        section: normalizeSection(item),
        titleOriginal: item.titleOriginal,
        summaryOriginal: item.summaryOriginal,
        titleZh: item.titleZh,
        summaryZh: item.summaryZh,
        whyImportant: item.whyImportant,
        detailZh: item.detailZh,
        lang: item.lang,
        perspectives: item.perspectives,
        tags: item.tags,
        imageUrl: item.imageUrl,
        imageBlobKey: item.imageBlobKey,
        sourceName: item.sourceName,
        publishedAt: item.publishedAt,
        favoritedAt: new Date(),
      });
      ctx.invalidateQueries();
      return { favorited: true };
    },
  }),

  refreshNews: defineAction({
    description:
      "Daily 08:00 (Asia/Shanghai) refresh of the cumulative feed: fetches overseas and domestic feeds and selects up to 10 new 国内新闻 + 10 国外新闻 + 10 慢读 (7 domestic / 3 overseas long-form) to place on top, never repeating a story already shown, read, or 收藏； each section keeps only the last 7 days (older rows auto-pruned, 收藏 snapshots never pruned). Tilted by reading and 收藏 interest with exploration slots kept; a failed attempt retries once, and on failure nothing is added and the page says so.",
    request: z.object({}),
    response: z.object({ status: refreshStatusSchema, count: z.number() }),
    async handler(ctx) {
      // Owner-only maintenance: this fans out raw fetches to every feed.
      // The daily 08:00 schedule runs as the owner delegate, so the
      // automatic refresh is unaffected; view collaborators keep full
      // read access via listNews/listFavorites.
      if (ctx.viewer?.isOwner !== true)
        throw new Error("只有主人能触发版面更新。");
      // One refresh at a time: a click (or the morning cron) landing while
      // a refresh is already running joins that run instead of starting a
      // second full fetch+selection alongside it. Concurrent runs compete
      // for inference and stretch each other past the timeout, which is
      // how repeated clicks used to make the update never land. The page
      // polls listNews while status.running, so it picks the new edition
      // up when the running refresh saves it.
      const current = await refreshStatus(ctx, REFRESH_KEY);
      if (current.running) return { status: current, count: 0 };
      let count = 0;
      // The 2026-12-27 08:00 run died on the old 170s deadline: feeds +
      // four parallel selections + 30 image downloads occasionally need
      // longer, and the whole edition was discarded. The reader is fine
      // with it taking longer (he is not up at 8 anyway), so the fetch
      // deadline is now 5 minutes, images are attached only after the
      // edition is saved (see save below), and a failed attempt retries
      // once after a short pause before giving up to the previous edition.
      const attempt = () =>
        refreshData(ctx, REFRESH_KEY, {
          label: "新闻",
          timeoutMs: 300_000,
          fetch: async (signal) => {
            const edition = await buildEdition(ctx, signal);
            // Cumulative feed: a refresh only has to add something new.
            // Zero new picks means the sources/selection failed, so the
            // attempt counts as failed (and retries) instead of silently
            // re-dating yesterday's paper.
            if (edition.length === 0) throw new Error("这次没选出新内容，保留现有版面。");
            return { edition, signal };
          },
          save: async ({ edition, signal }) => {
            count = edition.length;
            const db = ctx.db<typeof schema>();
            const now = new Date();
            // Append-only: today's picks go on top of the feed, previous
            // days stay below for scrolling back — but only the last 7
            // days per section. Older rows are pruned here so the feed
            // never accumulates enough to feel sluggish; 收藏 snapshots
            // are untouched and keep their own copies forever. Pruned
            // stories first leave their URL + title in seen_stories, so
            // selection keeps excluding them long after the row is gone
            // (慢读 candidates reach back ~6 months).
            const pruneBefore = new Date(now.getTime() - FEED_RETENTION_MS);
            const prunedRows = await db
              .select()
              .from(schema.newsItems)
              .where(lt(schema.newsItems.fetchedAt, pruneBefore));
            const statements: BatchItem<"sqlite">[] = [
              db
                .delete(schema.newsItems)
                .where(lt(schema.newsItems.fetchedAt, pruneBefore)),
              db
                .delete(schema.seenStories)
                .where(lt(schema.seenStories.seenAt, new Date(now.getTime() - SEEN_RETENTION_MS))),
            ];
            for (const row of prunedRows) {
              statements.push(
                db
                  .insert(schema.seenStories)
                  .values({
                    sourceUrl: row.sourceUrl,
                    titleKey: titleKey(row.titleOriginal),
                    seenAt: row.fetchedAt,
                  })
                  .onConflictDoNothing(),
              );
            }
            for (const item of edition) {
              statements.push(
                db.insert(schema.newsItems).values({ ...item, fetchedAt: now }),
              );
            }
            const [first, ...rest] = statements;
            if (first) await db.batch([first, ...rest]);
            // The edition is safely saved before any image work starts:
            //配图 is decoration and must never sink the day's paper.
            // Images download under their own soft deadline and are
            // written back onto the saved rows; whatever did not finish
            // simply renders as a text cover. Status stays "running"
            // through this phase, so an open page keeps polling and the
            // photos appear as they land.
            try {
              await resolveImages(ctx, edition, signal);
              const updates: BatchItem<"sqlite">[] = edition.map((item) =>
                db
                  .update(schema.newsItems)
                  .set({ imageUrl: item.imageUrl, imageBlobKey: item.imageBlobKey })
                  .where(
                    and(
                      eq(schema.newsItems.sourceUrl, item.sourceUrl),
                      eq(schema.newsItems.fetchedAt, now),
                    ),
                  ),
              );
              const [uFirst, ...uRest] = updates;
              if (uFirst) await db.batch([uFirst, ...uRest]);
            } catch {
              // Imageless is a fine edition; never fail the refresh here.
            }
            // Drop image blobs of pruned history rows that neither a
            // surviving feed row nor a收藏 snapshot references any more.
            if (prunedRows.length > 0) {
              const [surviving, favRows] = await Promise.all([
                db.select().from(schema.newsItems),
                db.select().from(schema.favorites),
              ]);
              const kept = new Set(
                [
                  ...surviving.map((r) => r.imageBlobKey),
                  ...favRows.map((f) => f.imageBlobKey),
                ].filter(Boolean),
              );
              await Promise.allSettled(
                prunedRows
                  .map((r) => r.imageBlobKey)
                  .filter((k): k is string => !!k && !kept.has(k))
                  .map((k) => ctx.blobs.delete(k)),
              );
            }
          },
        });
      let status;
      try {
        status = await attempt();
      } catch {
        // One automatic retry: a transient feed/inference stall at 08:00
        // should not cost the whole day's edition.
        await new Promise((resolve) => setTimeout(resolve, 20_000));
        status = await attempt();
      }
      ctx.invalidateQueries();
      return { status, count };
    },
  }),

  backfillImages: defineAction({
    description:
      "Re-resolves lead images for current-edition and 收藏 stories that have none yet, from each article's own page cover (og:image / JSON-LD / first body photo), so 慢读 pieces show their covers without waiting for the next daily edition; articles with no usable image stay text-only.",
    request: z.object({}),
    response: z.object({ checked: z.number(), filled: z.number() }),
    async handler(ctx) {
      // Owner-only maintenance: this raw-fetches article pages and images
      // for every imageless story. View collaborators keep read access.
      if (ctx.viewer?.isOwner !== true)
        throw new Error("只有主人能补配封面图。");
      const db = ctx.db<typeof schema>();
      // Newest first and capped: with a cumulative feed the imageless
      // history could be hundreds of rows, and only the recent top of
      // the feed is worth re-resolving covers for.
      const editionRows = await db
        .select()
        .from(schema.newsItems)
        .where(isNull(schema.newsItems.imageBlobKey))
        .orderBy(desc(schema.newsItems.fetchedAt))
        .limit(80);
      const favRows = await db
        .select()
        .from(schema.favorites)
        .where(isNull(schema.favorites.imageBlobKey));
      // One resolution per story, applied to both places it may live.
      const byUrl = new Map<string, EditionItem>();
      for (const r of editionRows) byUrl.set(r.sourceUrl, rowToEditionItem(r));
      for (const r of favRows) {
        if (byUrl.has(r.sourceUrl)) continue;
        byUrl.set(r.sourceUrl, {
          section: r.section,
          rank: 0,
          lang: r.lang ?? "zh",
          detailZh: r.detailZh,
          titleOriginal: r.titleOriginal,
          summaryOriginal: r.summaryOriginal,
          titleZh: r.titleZh,
          summaryZh: r.summaryZh,
          whyImportant: r.whyImportant,
          score: 0,
          perspectives: r.perspectives,
          tags: r.tags ?? "[]",
          imageUrl: r.imageUrl,
          imageBlobKey: null,
          sourceName: r.sourceName,
          sourceUrl: r.sourceUrl,
          publishedAt: r.publishedAt,
        });
      }
      const items = [...byUrl.values()];
      if (items.length === 0) return { checked: 0, filled: 0 };
      await resolveImages(ctx, items, AbortSignal.timeout(150_000));
      const filled = items.filter((i) => i.imageBlobKey);
      const statements: BatchItem<"sqlite">[] = [];
      for (const item of filled) {
        statements.push(
          db
            .update(schema.newsItems)
            .set({ imageUrl: item.imageUrl, imageBlobKey: item.imageBlobKey })
            .where(eq(schema.newsItems.sourceUrl, item.sourceUrl)),
          db
            .update(schema.favorites)
            .set({ imageUrl: item.imageUrl, imageBlobKey: item.imageBlobKey })
            .where(eq(schema.favorites.sourceUrl, item.sourceUrl)),
        );
      }
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return { checked: items.length, filled: filled.length };
    },
  }),

  markRead: defineAction({
    description:
      "Records reader behaviour on a story: detail/source opens mark it read (dimmed) and feed topic memory; a dwell (list停留) is only a very weak interest signal and never marks the story read.",
    request: z.object({
      id: z.number().int().positive().optional(),
      // 收藏 items may have left the current edition; they identify by URL.
      sourceUrl: z.string().min(1).optional(),
      action: z.enum(["detail", "source", "dwell"]),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const item = await findStory(ctx, args);
      if (!item) return { ok: false };
      await recordRead(ctx, item, args.action);
      return { ok: true };
    },
  }),

  expandDetail: defineAction({
    description:
      "Fetches one non-Chinese-original story's article (any section) and returns a detailed Chinese long summary (main facts, background, statements), cached on the row.",
    request: z.object({
      id: z.number().int().positive().optional(),
      // 收藏 items may have left the current edition; they identify by URL
      // and the generated 详解 caches back into the收藏 snapshot.
      sourceUrl: z.string().min(1).optional(),
    }),
    response: z.object({ detailZh: z.string(), cached: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const item = await findStory(ctx, args);
      if (!item) throw new Error("这条新闻已经更新掉了，刷新页面再试。");
      await recordRead(ctx, item, "detail");
      if (item.detailZh) {
        // Keep the收藏 snapshot's cache in step with the edition's.
        await db
          .update(schema.favorites)
          .set({ detailZh: item.detailZh })
          .where(eq(schema.favorites.sourceUrl, item.sourceUrl));
        return { detailZh: item.detailZh, cached: true };
      }
      if (normalizeSection(item) !== "game" && !detailAvailable(item)) {
        throw new Error("这条是中文原文，不需要详解，直接点来源链接看原文。");
      }

      const articleText = await fetchArticleText(item.sourceUrl);
      const detailZh = await writeDetail(
        ctx,
        { ...item, section: normalizeSection(item) },
        articleText,
      );
      // Cache wherever the story lives now: current edition and/or收藏.
      await db
        .update(schema.newsItems)
        .set({ detailZh })
        .where(eq(schema.newsItems.sourceUrl, item.sourceUrl));
      await db
        .update(schema.favorites)
        .set({ detailZh })
        .where(eq(schema.favorites.sourceUrl, item.sourceUrl));
      ctx.invalidateQueries();
      return { detailZh, cached: false };
    },
  }),
} satisfies ActionsModule;

// A story lives in the current edition, in收藏， or both. Look in the
// edition first (by id when given, else by URL), then in the收藏 snapshot
// so saved pieces keep working after they leave the edition.
async function findStory(
  ctx: Ctx,
  args: { id?: number; sourceUrl?: string },
): Promise<StoryRow | null> {
  const db = ctx.db<typeof schema>();
  if (args.id !== undefined) {
    const rows = await db
      .select()
      .from(schema.newsItems)
      .where(eq(schema.newsItems.id, args.id))
      .limit(1);
    if (rows[0]) return rows[0];
  }
  if (args.sourceUrl) {
    const rows = await db
      .select()
      .from(schema.newsItems)
      .where(eq(schema.newsItems.sourceUrl, args.sourceUrl))
      .limit(1);
    if (rows[0]) return rows[0];
    const favs = await db
      .select()
      .from(schema.favorites)
      .where(eq(schema.favorites.sourceUrl, args.sourceUrl))
      .limit(1);
    if (favs[0]) return favs[0];
  }
  return null;
}

// 展开详解 is offered for every item whose original language is not Chinese,
// whatever section it sits in. The feed language recorded at ingest is
// authoritative; rows saved before that column existed fall back to
// detecting the script of the original title/summary.
function detailAvailable(item: {
  lang: "en" | "zh" | null;
  titleOriginal: string;
  summaryOriginal: string;
}): boolean {
  if (item.lang) return item.lang !== "zh";
  return isNonChineseOriginal(item.titleOriginal, item.summaryOriginal);
}

function parseTags(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((t): t is string => typeof t === "string" && t.trim() !== "");
  } catch {
    return [];
  }
}

function parsePerspectives(raw: string | null): Perspective[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p): p is Perspective =>
        !!p &&
        typeof p === "object" &&
        typeof (p as Perspective).sourceName === "string" &&
        typeof (p as Perspective).sourceUrl === "string" &&
        typeof (p as Perspective).angleZh === "string",
    );
  } catch {
    return [];
  }
}

// Interest learning from reading behaviour and 收藏， driving both
// boards' mixes: news picks tilt toward topics the reader actually opens
// (常看 AI 就多推 AI), 慢读 picks likewise. Each story contributes its
// tags with a weight by action (收藏 6 > 展开详解 3 > 原文链接 2 >>
// 列表停留 0.2) and a ~30-day half-life, so interests drift smoothly:
// one stray click (weight 3 at most) stays below the 3.5 threshold,
// while repeated reading of a topic crosses it and keeps growing.
// 收藏 is deliberately the strongest signal — saving a piece is a clear
// "more like this" — so a single fresh favorite (6) crosses the
// threshold on its own and its topics start tilting both boards at the
// next edition; un-收藏 removes the row, so the weight drops back out
// by itself. List dwell is near-negligible (a pause while scrolling is
// barely a signal) and never marks a story read. Two profiles share the
// signals: the focus board's own reading/收藏 counts in full, the other
// board's counts half, so a topic followed in the news can still tilt
// long-form picks and vice versa. Exploration is protected at selection
// time (capped interest share + exploration slots in the prompts), so
// even a shelf full of one domain never takes over the whole edition.
interface InterestTag {
  tag: string;
  weight: number;
}

function interestProfile(
  history: { tags: string; action: string; section: string; readAt: Date }[],
  favorites: { tags: string | null; section: string; favoritedAt: Date }[],
  focus: "news" | "slow",
): InterestTag[] {
  const actionWeight: Record<string, number> = { detail: 3, source: 2, dwell: 0.2 };
  const now = Date.now();
  const weights = new Map<string, number>();
  const add = (tags: string | null, section: string, at: Date, weight: number) => {
    const ageDays = Math.max(0, (now - at.getTime()) / 86_400_000);
    const decay = Math.pow(0.5, ageDays / 30);
    const ownBoard = focus === "slow" ? section === "game" : section !== "game";
    const base = weight * decay * (ownBoard ? 1 : 0.5);
    for (const tag of parseTags(tags)) {
      weights.set(tag, (weights.get(tag) ?? 0) + base);
    }
  };
  for (const h of history.slice(0, 200)) {
    add(h.tags, h.section, h.readAt, actionWeight[h.action] ?? 1);
  }
  // 收藏： the strongest signal (6, above opening the piece). Computed
  // live from the favorites table, so un-收藏 subtracts it automatically.
  for (const f of favorites) {
    add(f.tags, f.section, f.favoritedAt, 6);
  }
  return [...weights.entries()]
    .filter(([, w]) => w >= 3.5)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([tag, weight]) => ({ tag, weight }));
}

// Strongest action wins per story: a later list dwell must never overwrite
// (and thereby un-read) a story the reader actually opened, and a source
// click after 展开详解 keeps the stronger detail record. Dwell only ever
// creates/upgrades its own weak interest row.
const ACTION_RANK: Record<string, number> = { dwell: 1, source: 2, detail: 3 };

async function recordRead(
  ctx: Ctx,
  item: { sourceUrl: string; titleZh: string; section: string; tags: string | null },
  action: "detail" | "source" | "dwell",
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const existing = await db
    .select()
    .from(schema.readHistory)
    .where(eq(schema.readHistory.sourceUrl, item.sourceUrl))
    .limit(1);
  const prev = existing[0];
  if (prev && (ACTION_RANK[prev.action] ?? 0) > (ACTION_RANK[action] ?? 0)) return;
  await db
    .insert(schema.readHistory)
    .values({
      sourceUrl: item.sourceUrl,
      titleZh: item.titleZh,
      section: item.section,
      tags: JSON.stringify(parseTags(item.tags)),
      action,
      readAt: new Date(),
    })
    .onConflictDoUpdate({
      target: schema.readHistory.sourceUrl,
      set: {
        readAt: new Date(),
        action,
        titleZh: item.titleZh,
        section: item.section,
        tags: JSON.stringify(parseTags(item.tags)),
      },
    });
}

function isNonChineseOriginal(title: string, summary: string): boolean {
  const text = `${title} ${summary}`;
  const cjk = (text.match(/[\u3400-\u9fff]/g) ?? []).length;
  const kana = (text.match(/[\u3040-\u30ff]/g) ?? []).length;
  const hangul = (text.match(/[\uac00-\ud7af]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  // Japanese/Korean originals carry a substantial kana/hangul share; a
  // Chinese article merely quoting a Japanese title does not.
  if (kana >= 2 && kana / (kana + cjk) > 0.15) return true;
  if (hangul >= 2 && hangul / (hangul + cjk) > 0.15) return true;
  if (cjk === 0) return latin > 0;
  // Chinese items may carry English product names; foreign items rarely
  // carry more than a stray Chinese name, so a low CJK share means foreign.
  return cjk / (cjk + latin) < 0.12;
}

const detailSchema = z.object({
  sections: z.array(
    z.object({ heading: z.string().min(1), body: z.string().min(1) }),
  ),
});

async function writeDetail(
  ctx: Ctx,
  item: {
    titleOriginal: string;
    summaryOriginal: string;
    sourceName: string;
    section: string;
    lang: "en" | "zh" | null;
  },
  articleText: string,
): Promise<string> {
  const isSlow = item.section === "game";
  const prompt = isSlow
    ? `你是一位长文编辑。下面是 ${item.sourceName} 一篇${item.lang === "zh" ? "中文" : "外文"}长文的原文摘录。请用中文写一份详细的长摘要，让读者读完能真正吃透这篇文章讲了什么、为什么有意思。\n\n要求：\n- 用自己的话重新组织叙述，不要逐句翻译或大段照抄原文表述；精彩的关键句可以短引并注明出处语境。\n- 分 3-4 个小节，每节一个简短小标题（例如「背景」「讲了什么」「关键细节」「为什么值得读」，按内容取舍）。\n- 讲清文章的主题、主要叙事或论点、关键人物与细节、作者的观察角度，以及它留下的思考。\n- 只写原文里有的内容，不编造、不补充原文之外的信息；原文没说清的就如实说尚不明确。\n- 全文中文约 800-1200 字，平实清楚，有信息量，不喊口号。\n\n标题：${item.titleOriginal}\n导语：${item.summaryOriginal}\n\n原文摘录：\n${articleText}`
    : `你是一位新闻编辑。下面是媒体 ${item.sourceName} 一篇外文报道的原文摘录。请用中文写一份详细的长摘要，让没读原文的年轻读者也能完整了解这件事。\n\n要求：\n- 用自己的话重新组织叙述，不要逐句翻译原文，不要大段照抄原文表述；关键人物原话可以短引并注明是谁说的。\n- 分 3-4 个小节，每节一个简短小标题（例如「发生了什么」「背景」「各方表态」「接下来看什么」，按内容取舍）。\n- 覆盖原文的主要事实、关键数字、事件背景、各方立场与表态，以及原文提到的后续发展或不确定性。\n- 只写原文里有的内容，不编造、不补充原文之外的信息；原文没说清的就如实说尚不明确。\n- 全文中文约 700-1100 字，平实清楚，不喊口号，不加自己的评论。\n\n标题：${item.titleOriginal}\n导语：${item.summaryOriginal}\n\n原文摘录：\n${articleText}`;
  const result = await ctx.inference.complete(prompt, {
    schema: detailSchema,
    timeout_secs: 120,
  });
  const sections = result.sections.slice(0, 5).filter((s) => s.body.trim());
  if (sections.length === 0) throw new Error("详解没能生成出来，稍后再试一次。");
  return sections
    .map((s) => `【${s.heading.trim()}】\n${s.body.trim()}`)
    .join("\n\n");
}

async function fetchArticleText(url: string): Promise<string> {
  // 知乎日报 story pages are JS shells; its public API returns the body.
  const zhihu = url.match(/^https:\/\/daily\.zhihu\.com\/story\/(\d+)/);
  if (zhihu) {
    try {
      const res = await fetch(`https://daily.zhihu.com/api/4/news/${zhihu[1]}`, {
        signal: AbortSignal.timeout(25_000),
        headers: { "user-agent": "Mozilla/5.0", accept: "application/json" },
      });
      if (res.ok) {
        const data = (await res.json()) as { body?: string };
        const text = cleanText(data.body ?? "");
        if (text.length >= 600) return text.slice(0, 14_000);
      }
    } catch {
      // Fall through to the generic page fetch below.
    }
  }
  let res: Response;
  try {
    res = await fetch(url, {
      signal: AbortSignal.timeout(25_000),
      headers: {
        "user-agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
        accept: "text/html,application/xhtml+xml,*/*",
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
      },
    });
  } catch {
    throw new Error("原文页面没抓到，可能是网络问题，稍后再试或点来源链接看原文。");
  }
  if (!res.ok) {
    throw new Error(`原文页面返回了 ${res.status}，暂时抓不到，可以点来源链接看原文。`);
  }
  const html = (await res.text()).slice(0, 1_500_000);
  const text = extractArticleText(html);
  if (text.length < 600) {
    throw new Error("原文页面能抓到的正文太少（可能有付费墙），可以点来源链接看原文。");
  }
  return text.slice(0, 14_000);
}

function extractArticleText(html: string): string {
  const fromJsonLd = articleBodyFromJsonLd(html);
  if (fromJsonLd.length >= 600) return fromJsonLd;

  let scope = html;
  const article = html.match(/<article[\s>][\s\S]*?<\/article>/i)?.[0];
  const main = html.match(/<main[\s>][\s\S]*?<\/main>/i)?.[0];
  if (article && article.length > 2000) scope = article;
  else if (main && main.length > 2000) scope = main;

  scope = scope
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|header|footer|nav|aside|form|figure|figcaption|button)[\s>][\s\S]*?<\/\1>/gi, " ");

  const paragraphs: string[] = [];
  const seen = new Set<string>();
  for (const m of scope.matchAll(/<(p|h2|h3)[\s>][\s\S]*?<\/\1>/gi)) {
    const text = cleanText(m[0]);
    if (text.length < 40) continue;
    if (/^(advertisement|sign up|subscribe|read more|related|share|follow us)/i.test(text)) continue;
    const key = text.slice(0, 80);
    if (seen.has(key)) continue;
    seen.add(key);
    paragraphs.push(text);
  }
  return paragraphs.join("\n\n");
}

function articleBodyFromJsonLd(html: string): string {
  for (const m of html.matchAll(
    /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    try {
      const parsed: unknown = JSON.parse((m[1] ?? "").trim());
      const body = findArticleBody(parsed);
      if (body) return cleanText(body);
    } catch {
      // Not valid JSON; try the next block.
    }
  }
  return "";
}

function findArticleBody(node: unknown): string {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findArticleBody(child);
      if (found) return found;
    }
    return "";
  }
  if (node && typeof node === "object") {
    const record = node as Record<string, unknown>;
    if (typeof record.articleBody === "string" && record.articleBody.length >= 600) {
      return record.articleBody;
    }
    for (const value of Object.values(record)) {
      const found = findArticleBody(value);
      if (found) return found;
    }
  }
  return "";
}

async function buildEdition(ctx: Ctx, signal: AbortSignal): Promise<EditionItem[]> {
  const settled = await Promise.allSettled(FEEDS.map((f) => fetchFeed(f, signal)));
  const all: Candidate[] = [];
  for (const r of settled) if (r.status === "fulfilled") all.push(...r.value);
  if (all.length === 0) throw new Error("所有新闻源都没抓到，保留上一版。");

  const db = ctx.db<typeof schema>();
  const history = await db
    .select()
    .from(schema.readHistory)
    .orderBy(desc(schema.readHistory.readAt))
    .limit(200);
  const favRows = await db.select().from(schema.favorites);
  const newsProfile = interestProfile(history, favRows, "news");
  const slowProfile = interestProfile(history, favRows, "slow");
  // Cumulative feed dedupe: a story the reader has already been shown —
  // anywhere in the feed's history, opened (detail/source), or 收藏 —
  // never enters a new edition again. It stays where it was, below in
  // the history (and in 收藏）, instead of resurfacing on top just
  // because the interest profile likes its topic. That is exactly how a
  // read-and-favorited 慢读 piece once came back as the next day's lead.
  // Titles are matched too, so the same piece re-served under a tweaked
  // URL is still recognised.
  const prevRows = await db.select().from(schema.newsItems);
  // Stories pruned from the 7-day feed still count as shown: their
  // URL/title trace in seen_stories keeps them out of new editions.
  const seenRows = await db.select().from(schema.seenStories);
  const seenUrls = new Set<string>([
    ...prevRows.map((r) => r.sourceUrl),
    ...seenRows.map((r) => r.sourceUrl),
    ...favRows.map((f) => f.sourceUrl),
    ...history
      .filter((h) => h.action === "detail" || h.action === "source")
      .map((h) => h.sourceUrl),
  ]);
  const seenTitles = new Set<string>([
    ...prevRows.map((r) => titleKey(r.titleOriginal)),
    ...seenRows.map((r) => r.titleKey).filter(Boolean),
    ...favRows.map((f) => titleKey(f.titleOriginal)),
  ]);
  const fresh = all.filter(
    (c) => !seenUrls.has(c.url) && !seenTitles.has(titleKey(c.title)),
  );

  // All selections （新闻国内/国外 + 慢读's two pools) run in
  // parallel; running 慢读 after the news sections used to stack two
  // inference rounds and stretch a refresh past a minute and a half.
  // 慢读 picks that duplicate a news pick （虎嗅 feeds both 新闻·国内 and
  // 慢读) are dropped at assembly and backfilled from its extras, so the
  // 70/30 quota survives without serializing.
  // A section whose selection fails or finds no fresh candidates simply
  // adds nothing today — its history is already in the feed below, so
  // there is no previous edition to fall back to and nothing repeats.
  const sections: Section[] = ["china", "world"];
  const [perSection, slowPools] = await Promise.all([
    Promise.all(
      sections.map(async (section) => {
        // News is recency-first: only the last ~3 days enter the pool,
        // older stories are excluded outright （旧闻不要）.
        const candidates = pickCandidates(fresh.filter((c) => c.section === section), {
          days: 3,
          cap: 34,
        });
        if (candidates.length === 0) return [];
        try {
          return await selectSection(ctx, section, candidates, newsProfile);
        } catch {
          return [];
        }
      }),
    ),
    selectSlowPools(ctx, fresh.filter((c) => c.section === "game"), slowProfile),
  ]);
  const edition: EditionItem[] = [];
  for (const items of perSection) edition.push(...items);
  const newsUrls = new Set(edition.map((i) => i.sourceUrl));
  edition.push(...assembleSlow(slowPools, newsUrls));
  // Carry cached 详解 over for stories that survive into the new edition,
  // including ones cached only in a收藏 snapshot.
  const prevDetail = new Map(
    [...prevRows, ...favRows]
      .filter((r) => r.detailZh)
      .map((r) => [r.sourceUrl, r.detailZh]),
  );
  for (const item of edition) {
    if (!item.detailZh) item.detailZh = prevDetail.get(item.sourceUrl) ?? null;
  }
  // Images are deliberately not resolved here: the caller saves the
  // edition first, then attaches lead images under their own deadline,
  // so slow image CDNs can never discard a finished selection.
  return edition;
}

function rowToEditionItem(r: typeof schema.newsItems.$inferSelect): EditionItem {
  return {
    section:
      r.section === "ai" ? (r.lang === "zh" ? "china" : "world") : r.section,
    rank: r.rank,
    lang: r.lang ?? "zh",
    detailZh: r.detailZh,
    titleOriginal: r.titleOriginal,
    summaryOriginal: r.summaryOriginal,
    titleZh: r.titleZh,
    summaryZh: r.summaryZh,
    whyImportant: r.whyImportant,
    score: r.score ?? 0,
    perspectives: r.perspectives,
    tags: r.tags ?? "[]",
    imageUrl: r.imageUrl,
    imageBlobKey: r.imageBlobKey,
    sourceName: r.sourceName,
    sourceUrl: r.sourceUrl,
    publishedAt: r.publishedAt,
  };
}

function pickCandidates(
  list: Candidate[],
  opts: { days?: number; cap?: number; perSourceCap?: number; preferImage?: boolean } = {},
): Candidate[] {
  const cutoff = Date.now() - (opts.days ?? 3) * 24 * 3600_000;
  const seen = new Set<string>();
  const fresh = list
    .filter((c) => !c.publishedAt || c.publishedAt.getTime() >= cutoff)
    .sort((a, b) => (b.publishedAt?.getTime() ?? 0) - (a.publishedAt?.getTime() ?? 0));
  // 慢读 pieces each need a cover, so its pools fill from image-carrying
  // candidates first (recency order kept inside each group); imageless
  // pieces still enter when the pool has room, and quality is judged by
  // the selection model either way.
  const ordered = opts.preferImage
    ? [...fresh.filter((c) => c.imageUrl), ...fresh.filter((c) => !c.imageUrl)]
    : fresh;
  const out: Candidate[] = [];
  const perSource = new Map<string, number>();
  for (const c of ordered) {
    const key = c.title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "").slice(0, 60);
    if (seen.has(key) || seen.has(c.url)) continue;
    const cap =
      // 中新网 is authoritative but mostly text-only; capping it lower and
      // letting image-carrying IT之家/量子位 fill more of the pool keeps
      // the domestic page visual without dropping important policy news.
      opts.perSourceCap ?? (c.source === "IT之家" ? 10 : c.source === "中新网" ? 10 : 12);
    if ((perSource.get(c.source) ?? 0) >= cap) continue;
    seen.add(key);
    seen.add(c.url);
    perSource.set(c.source, (perSource.get(c.source) ?? 0) + 1);
    out.push(c);
    if (out.length >= (opts.cap ?? 30)) break;
  }
  return out;
}

const selectionSchema = z.object({
  picks: z.array(
    z.object({
      index: z.number().int().min(0),
      // Importance 0-10, one decimal. Below 5 the story is dropped as filler.
      score: z.number().min(0).max(10),
      titleZh: z.string().min(1),
      summaryZh: z.string(),
      whyImportant: z.string(),
      tags: z.array(z.string().min(1)).max(4),
      // Same event covered by other outlets among the candidates, with each
      // outlet's emphasis. Empty when no second outlet covers it.
      perspectives: z
        .array(
          z.object({
            index: z.number().int().min(0),
            angleZh: z.string().min(1),
          }),
        )
        .max(3),
    }),
  ),
});

const SECTION_GUIDE: Record<Section, string> = {
  world:
    "新闻·国外：只选海外媒体报道的真正重大的国际新闻——战争与冲突进展、选举与政权变动、外交与制裁、重大灾难、影响全球的经济政策；国外 AI 与科技的重大突破（模型/产品发布、研究突破、算力芯片、重要公司动向）也混在这个板块里选，不要单独凑数。剔除花边、体育、娱乐、地方小事、观点专栏和软文榜单。同一事件多家报道只选一条，优先通讯社式的一手报道。",
  china:
    "新闻·国内：选对普通人生活有实际影响的国内大事——政策、经济、民生、教育就业、重大事件；国内 AI 与科技的重要进展（大模型、产品、公司动向）也混在这个板块里选。剔除娱乐八卦、明星、纯宣传稿、猎奇社会新闻和软文营销。",
  game: "慢读：有嚼头的长文阅读，不是新闻。",
};

async function selectSection(
  ctx: Ctx,
  section: Section,
  candidates: Candidate[],
  profile: InterestTag[],
): Promise<EditionItem[]> {
  const ageLabel = (c: Candidate) => {
    if (!c.publishedAt) return "时间未知";
    const h = Math.max(0, (Date.now() - c.publishedAt.getTime()) / 3600_000);
    return h < 1 ? "1小时内" : h < 24 ? `${Math.round(h)}小时前` : `${Math.round(h / 24)}天前`;
  };
  const listing = candidates
    .map(
      (c, i) =>
        `[${i}] (${c.source}, ${ageLabel(c)}${c.imageUrl ? ", 有图" : ", 无图"}) ${c.title}\n${c.summary.slice(0, 260)}`,
    )
    .join("\n\n");
  const strength = (w: number) => (w >= 10 ? "强" : w >= 6 ? "中" : "弱");
  const interestLine =
    profile.length > 0
      ? `\n读者近期持续阅读的主题（由阅读行为自动学习，括号里是强度）：${profile
          .map((t) => `${t.tag}(${strength(t.weight)})`)
          .join("、")}。选稿在重要性优先的前提下向兴趣倾斜：强度越高的主题占比越多（例如常看 AI 就多选 AI 条目、常收藏游戏就多选游戏相关），但贴合兴趣的最多约三成（10 条里同一领域至多 3-4 条），其余留给真正重要的大事和探索位；哪怕某个主题权重再强也不要整版主推同一领域、不要因此选入本身不重要的新闻或夸大分数。`
      : `\n还不知道读者的兴趣：请做均衡搭配，重大事件、经济民生、科技 AI 等不同领域都覆盖，方便系统从他的阅读里慢慢学习。`;
  const perspectiveGuide =
    section === "world"
      ? `\n- perspectives：多视角对比。在候选里找报道同一事件的其他媒体（不同来源），最多 3 家，给出各自的 index 和 angleZh。必须是同一具体事件（同一时间、同一地点或主体、同一进展）；只是同一主题、同一人物或同一议题的相关报道不算，不要放进来。angleZh 一句话中文，写这家在标题/摘要里强调了什么、用了什么措辞或立场角度（例如强调平民伤亡、强调官方说法、强调经济影响）。只能根据该家候选的标题和摘要判断，看不出来就如实写它报道的侧重点，不要编造立场。找不到其他媒体报道同一事件时给空数组，宁可空着也不要错配。`
      : `\n- perspectives：如候选里有其他媒体报道同一具体事件（不是仅主题相关），可附最多 2 家（index + angleZh 一句话写其强调点，只能依据其标题/摘要）；没有就给空数组，宁可空着也不要错配。`;
  const result = await ctx.inference.complete(
    `你是一位新闻编辑。下面是「${section}」板块的候选新闻（来自各媒体 RSS，编号即 index）。\n${SECTION_GUIDE[section]}${interestLine}\n\n请按重要性从高到低选出 12 条（前 10 条是正选、后 2 条是备选；版面固定每版 10 条，国内、国外各 10 条）。时效优先：新闻要推近几天的、越新越好，候选已限定在约 3 天内；同等重要时明显优先更新的（几小时内 > 昨天 > 两三天前），两三天前的旧闻除非仍在持续发酵、确有新进展，否则不要选，score 里也要体现时效（越旧分越低）。标「有图」的候选在同等重要性时优先选（版面需要配图），但不要为了配图选入不重要的新闻，也不要把没图的重大新闻挤掉——没图的重要新闻靠排版呈现。同一事件多家报道只选一条作为主条目，其他家的报道放进 perspectives，不要重复选。对每条给出：\n- index：候选编号\n- score：重要性分 0-10（一位小数）。9-10 是改变局势的大事，7-8 是重要新闻，5-6 是值得一看，5 以下属于凑数。打分要拉开差距，不要都挤在 7 分上下。\n- titleZh：中文标题。英文原标题要忠实翻译，不夸大、不加原文没有的信息；中文原标题可原样或微调。\n- summaryZh：一到两句中文摘要，只写候选材料里有的事实，不编造数字和细节。\n- whyImportant：一句话「为什么重要」，帮读者判断这条新闻的影响，平实具体，不喊口号；不要硬扯和读者身份的关系，也不要写「与某某无关」这类话。\n- tags：2-4 个简短中文主题标签（如「俄乌战争」「就业」「新番」），用稳定通用的说法，方便以后匹配同一主题；涉及人工智能的条目 tags 里统一包含「AI」，再加具体主题（如「大模型」「AI芯片」）。${perspectiveGuide}\n\n候选新闻：\n${listing}`,
    { schema: selectionSchema, timeout_secs: 150 },
  );
  const used = new Set<number>();
  const picked: EditionItem[] = [];
  for (const pick of result.picks) {
    const c = candidates[pick.index];
    if (!c || used.has(pick.index)) continue;
    used.add(pick.index);
    const perspectives: Perspective[] = [];
    const seenSources = new Set<string>([c.source]);
    for (const p of pick.perspectives) {
      const other = candidates[p.index];
      if (!other || p.index === pick.index || seenSources.has(other.source)) continue;
      seenSources.add(other.source);
      perspectives.push({
        sourceName: other.source,
        titleOriginal: other.title,
        sourceUrl: other.url,
        angleZh: p.angleZh.trim(),
      });
      if (perspectives.length >= 3) break;
    }
    picked.push({
      section,
      rank: 0,
      lang: c.lang,
      detailZh: null,
      titleOriginal: c.title,
      summaryOriginal: c.summary,
      titleZh: pick.titleZh.trim(),
      summaryZh: pick.summaryZh.trim(),
      whyImportant: pick.whyImportant.trim(),
      score: Math.round(pick.score * 10) / 10,
      perspectives: perspectives.length > 0 ? JSON.stringify(perspectives) : null,
      tags: JSON.stringify(
        [...new Set(pick.tags.map((t) => t.trim()).filter(Boolean))].slice(0, 4),
      ),
      imageUrl: c.imageUrl,
      imageBlobKey: null,
      sourceName: c.source,
      sourceUrl: c.url,
      publishedAt: c.publishedAt,
    });
  }
  // Order by importance with two smooth, never-displayed nudges: matching
  // a followed topic (≤0.8, so 常看 AI 的人 AI 条目自然靠前、多占名额） and
  // carrying a lead image (+0.3). The edition is fixed at 10 per section
  // （国内 10 / 国外 10 / 慢读 10, daily 08:00), so the best 10 available
  // always fill the page.
  // Recency weight: fresh stories float up, anything older than ~3 days
  // is heavily penalised (the pool already excludes it; this guards the
  // ranking if a feed date slips through).
  const recency = (item: EditionItem) => {
    if (!item.publishedAt) return -0.2;
    const h = (Date.now() - item.publishedAt.getTime()) / 3600_000;
    if (h <= 6) return 0.6;
    if (h <= 12) return 0.45;
    if (h <= 24) return 0.3;
    if (h <= 48) return 0.15;
    if (h <= 72) return 0;
    return -1.5;
  };
  const effective = (item: EditionItem) =>
    item.score +
    recency(item) +
    Math.min(
      0.8,
      profile
        .filter((t) => parseTags(item.tags).includes(t.tag))
        .reduce((sum, t) => sum + Math.min(0.4, t.weight * 0.04), 0),
    ) +
    (item.imageUrl ? 0.3 : 0);
  picked.sort((a, b) => effective(b) - effective(a));
  const kept = picked.slice(0, 10);
  kept.forEach((item, i) => {
    item.rank = i;
  });
  return kept;
}


// ---- 慢读 ---------------------------------------------------------------
// Long-form reading, not news: ~10 pieces per edition, domestic ~70% and
// overseas ~30% (7 + 3), enforced by selecting the two pools separately.
// The mix follows the reader's interest profile smoothly (see
// interestProfile) while always keeping exploration slots from domains
// the reader rarely opens, so it never collapses into a filter bubble.
interface SlowPools {
  zh: EditionItem[];
  en: EditionItem[];
}

// Selects both 慢读 pools (each ordered, extras included). A pool whose
// selection fails or finds no fresh candidates adds nothing today; the
// pieces already in the feed stay below as history.
async function selectSlowPools(
  ctx: Ctx,
  all: Candidate[],
  profile: InterestTag[],
): Promise<SlowPools> {
  // 慢读 has no recency gate: a nourishing long-form piece from months
  // ago is as welcome as yesterday's, so the window is ~6 months and
  // quality alone decides (feeds naturally surface mostly recent items).
  const zhPool = pickCandidates(all.filter((c) => c.lang === "zh"), {
    days: 180,
    cap: 40,
    perSourceCap: 12,
    preferImage: true,
  });
  const enPool = pickCandidates(all.filter((c) => c.lang === "en"), {
    days: 180,
    cap: 28,
    perSourceCap: 6,
    preferImage: true,
  });
  const pick = async (
    pool: Candidate[],
    target: number,
  ): Promise<EditionItem[]> => {
    if (pool.length === 0) return [];
    try {
      return await selectSlowPool(ctx, pool, target, profile);
    } catch {
      return [];
    }
  };
  const [zh, en] = await Promise.all([pick(zhPool, 7), pick(enPool, 3)]);
  return { zh, en };
}

// Quota first (7 domestic + 3 overseas); picks duplicating a news-section
// story are dropped, and if a pool comes up short the other's extra picks
// backfill so the section still fills, keeping the ratio as close to
// 70/30 as the day's material allows.
function assembleSlow(pools: SlowPools, newsUrls: Set<string>): EditionItem[] {
  const zhPicks = pools.zh.filter((i) => !newsUrls.has(i.sourceUrl));
  const enPicks = pools.en.filter((i) => !newsUrls.has(i.sourceUrl));
  const kept = [...zhPicks.slice(0, 7), ...enPicks.slice(0, 3)];
  const extras = [...zhPicks.slice(7), ...enPicks.slice(3)].sort(
    (a, b) => b.score - a.score,
  );
  while (kept.length < 10 && extras.length > 0) {
    const next = extras.shift();
    if (next) kept.push(next);
  }
  kept.sort((a, b) => b.score - a.score);
  kept.forEach((item, i) => {
    item.rank = i;
  });
  return kept;
}

async function selectSlowPool(
  ctx: Ctx,
  candidates: Candidate[],
  target: number,
  profile: InterestTag[],
): Promise<EditionItem[]> {
  const listing = candidates
    .map(
      (c, i) =>
        `[${i}] (${c.source}${c.publishedAt ? `, ${c.publishedAt.toISOString().slice(0, 10)}` : ""}${c.imageUrl ? ", 有图" : ", 无图"}) ${c.title}\n${c.summary.slice(0, 320)}`,
    )
    .join("\n\n");
  const strength = (w: number) => (w >= 10 ? "强" : w >= 6 ? "中" : "弱");
  const interestLine =
    profile.length > 0
      ? `\n读者近期持续阅读的主题（由阅读行为自动学习，括号里是强度）：${profile
          .map((t) => `${t.tag}(${strength(t.weight)})`)
          .join("、")}。选稿时约六成贴合这些兴趣（强度越高的占比越多，例如常收藏游戏史就多选游戏相关长文），但同一领域至多约六成，其余至少三四篇留作探索位：选读者较少看的领域里真正优质的长文，帮他打开新领域；哪怕收藏全是同一领域也不要整版主推那一类，防信息茧房。`
      : `\n还不知道读者的兴趣：请做多样搭配，覆盖人文社科、旅游见闻、生活随笔、历史考据、科技观察等不同领域，方便系统从他的阅读里慢慢学习。`;
  const result = await ctx.inference.complete(
    `你是一位长文杂志编辑。下面是「慢读」板块的候选文章（编号即 index）。这个板块不是新闻，定位是「有嚼头的长文阅读」：没有时间跨度限制，几个月前的优质长文照样选，不要因为发表时间旧而降分或排除，只看质量、有没有营养；不设领域边界：游戏动漫、人文社科、旅游见闻、生活随笔、历史考据、科技观察、自然地理、人物故事……什么领域都可以，唯一标准是长文质量——有信息量、有观点、读完有收获；领域只作标签，不作门槛。${interestLine}\n\n请按质量从高到低选出 ${target + 3} 篇（前 ${target} 篇是正选，后面是备选）。慢读每篇都要有封面版面：标「有图」的候选明显优先选，质量接近时一律选带图的，只有明显高出一截的没图长文才值得占名额，入选的没图篇目尽量少；但不要为了配图选入质量明显不够的文章凑数。严格剔除：新闻快讯、发售/更新资讯、促销导购、攻略、榜单盘点、软文、标题党、水文、纯产品评测参数文。同一主题不要重复选，同一来源最多选 2 篇，保证来源多样。\n对每篇给出：\n- index：候选编号\n- score：可读性与信息量分 0-10（一位小数）。9-10 是读完会想收藏的长文，7-8 是扎实有嚼头，5-6 是还不错，5 以下不值得占用版面。打分拉开差距。\n- titleZh：中文标题。英文原标题忠实翻译，不夸大；中文原标题可原样或微调，去掉标题党成分。\n- summaryZh：两到三句中文摘要，讲清这篇写了什么、有什么背景，只写候选材料里有的事实，不编造。\n- whyImportant：一句话「为什么值得读」，具体说它有意思在哪，平实不喊口号。\n- tags：2-4 个简短中文标签，第一个必须是领域标签，从这些里选（不够用可自拟同类说法）：游戏、动漫、旅游、生活、人文社科、科技文化、人物故事、历史、科学、自然地理、影视、音乐、社会观察；后面是具体主题（如「游戏史」「电竞」「城市漫游」），用稳定通用的说法方便以后匹配兴趣。\n- perspectives：给空数组。\n\n候选文章：\n${listing}`,
    { schema: selectionSchema, timeout_secs: 150 },
  );
  const used = new Set<number>();
  const picked: EditionItem[] = [];
  for (const pick of result.picks) {
    const c = candidates[pick.index];
    if (!c || used.has(pick.index)) continue;
    used.add(pick.index);
    const tags = [...new Set(pick.tags.map((t) => t.trim()).filter(Boolean))].slice(0, 4);
    // Smooth interest boost for ordering only (never displayed): matching
    // a followed topic nudges a piece up at most 0.8, so quality still
    // decides and exploration pieces are not buried.
    const boost = Math.min(
      0.8,
      profile
        .filter((t) => tags.includes(t.tag))
        .reduce((sum, t) => sum + Math.min(0.4, t.weight * 0.04), 0),
    );
    picked.push({
      section: "game",
      rank: 0,
      lang: c.lang,
      detailZh: null,
      titleOriginal: c.title,
      summaryOriginal: c.summary,
      titleZh: pick.titleZh.trim(),
      summaryZh: pick.summaryZh.trim(),
      whyImportant: pick.whyImportant.trim(),
      // Cover weighting: a piece carrying its own image gets +0.6, so at
      // near-equal quality the imaged piece wins the slot and the lead
      // cover; a clearly stronger imageless piece can still outrank it.
      score: Math.round((pick.score + boost + (c.imageUrl ? 0.6 : 0)) * 10) / 10,
      perspectives: null,
      tags: JSON.stringify(tags),
      imageUrl: c.imageUrl,
      imageBlobKey: null,
      sourceName: c.source,
      sourceUrl: c.url,
      publishedAt: c.publishedAt,
    });
  }
  picked.sort((a, b) => b.score - a.score);
  // At most 2 pieces per outlet, so one prolific feed cannot fill the
  // section; overflow stays available only if the pool runs short.
  const perSource = new Map<string, number>();
  const diverse: EditionItem[] = [];
  const overflow: EditionItem[] = [];
  for (const item of picked) {
    const n = perSource.get(item.sourceName) ?? 0;
    if (n < 2) {
      perSource.set(item.sourceName, n + 1);
      diverse.push(item);
    } else {
      overflow.push(item);
    }
  }
  const ordered = [...diverse, ...overflow];
  return ordered
    .filter((item, i) => item.score >= 5 || i < target)
    .slice(0, target + 3);
}


// ---- Article images ------------------------------------------------------
// Lead images come from the article itself: the feed's media tags or body
// <img>, else the article page's og:image. Bytes are copied into owned
// blob storage at refresh; the client never hotlinks a CDN URL. Anything
// unusable (tracking pixels, logos, svg/avif, oversized, fetch failure)
// leaves the item imageless and the UI renders a text cover instead —
// never a stock stand-in, never a broken image.

function usableImageUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let url = decodeEntities(raw.trim());
  if (url.startsWith("//")) url = `https:${url}`;
  if (!/^https?:\/\//i.test(url)) return null;
  if (/\.(svg|avif)(\?|$)/i.test(url)) return null;
  // Junk markers only as whole path/word segments, so a real photo whose
  // filename merely contains e.g. "iconic" is not thrown away.
  if (
    /(^|[/_.-])(tracking|pixel|logo|avatar|sprite|placeholder|favicon|blank)([/_.-]|$)/i.test(
      url,
    )
  ) {
    return null;
  }
  return url;
}

// Attribute value from a tag, either quote style.
function tagAttr(tagText: string, name: string): string | null {
  const m = tagText.match(new RegExp(`\\b${name}=(?:"([^"]*)"|'([^']*)')`, "i"));
  return m?.[1] ?? m?.[2] ?? null;
}

// Largest candidate from a srcset ("url 320w, url 960w, …").
function srcsetBest(srcset: string | null): string | null {
  if (!srcset) return null;
  let best: { url: string; width: number } | null = null;
  for (const part of srcset.split(",")) {
    const [url, descriptor] = part.trim().split(/\s+/);
    if (!url) continue;
    const width = Number(descriptor?.match(/^(\d+)w$/)?.[1] ?? 0);
    if (!best || width > best.width) best = { url, width };
  }
  return best?.url ?? null;
}

function extractFeedImage(block: string): string | null {
  // media:content / media:thumbnail, largest declared width wins.
  let best: { url: string; width: number } | null = null;
  for (const m of block.matchAll(/<media:(?:content|thumbnail)\b[^>]*>/gi)) {
    const tagText = m[0];
    const url = usableImageUrl(tagAttr(tagText, "url"));
    if (!url) continue;
    const type = tagAttr(tagText, "type") ?? "";
    if (type && !type.startsWith("image/")) continue;
    const width = Number(tagAttr(tagText, "width") ?? 0);
    if (!best || width > best.width) best = { url, width };
  }
  if (best) return best.url;
  const enclosure = block.match(/<enclosure\b[^>]*>/i)?.[0] ?? "";
  if (/type=(?:"image\/|'image\/)/i.test(enclosure)) {
    const url = usableImageUrl(tagAttr(enclosure, "url"));
    if (url) return url;
  }
  // Podcast-style cover tag some long-form feeds carry.
  const itunes = block.match(/<itunes:image\b[^>]*>/i)?.[0] ?? "";
  const itunesUrl = usableImageUrl(tagAttr(itunes, "href"));
  if (itunesUrl) return itunesUrl;
  // First real <img> in the body/description (entity-escaped or not).
  // Lazy-loaded feeds park the real URL in data-src/data-original and a
  // placeholder in src, so those win; srcset's largest is the last resort.
  const decoded = decodeEntities(block);
  for (const m of decoded.matchAll(/<img\b[^>]*>/gi)) {
    const tagText = m[0];
    const width = Number(tagAttr(tagText, "width") ?? tagAttr(tagText, "data-w") ?? 0);
    if (width > 0 && width < 200) continue;
    for (const candidate of [
      tagAttr(tagText, "data-src"),
      tagAttr(tagText, "data-original"),
      tagAttr(tagText, "data-lazy-src"),
      tagAttr(tagText, "src"),
      srcsetBest(tagAttr(tagText, "srcset")),
    ]) {
      const url = usableImageUrl(candidate);
      if (url) return url;
    }
  }
  return null;
}

// Some feeds only carry a small rendition (BBC 240px thumbnails, Guardian
// width=460). Ask the same CDN for a larger size first; the original URL
// stays as fallback, so a refused resize never loses the image.
function imageVariants(url: string): string[] {
  const variants: string[] = [];
  if (/ichef\.bbci\.co\.uk\/ace\/standard\/\d+\//.test(url)) {
    variants.push(url.replace(/\/ace\/standard\/\d+\//, "/ace/standard/976/"));
  }
  if (/i\.guim\.co\.uk\//.test(url) && /[?&]width=\d+/.test(url)) {
    variants.push(url.replace(/([?&]width=)\d+/, "$11200"));
  }
  variants.push(url);
  return variants;
}

function imageKey(url: string): string {
  let hash = 5381;
  for (let i = 0; i < url.length; i++) {
    hash = ((hash << 5) + hash + url.charCodeAt(i)) >>> 0;
  }
  return `news-img/${hash.toString(16)}-${url.length}`;
}

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

// Some CDNs serve real photos as image/jpg, application/octet-stream or
// with no type at all; the magic bytes are the honest check.
function sniffImageType(bytes: Uint8Array): string | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
    return "image/png";
  const head = String.fromCharCode(...bytes.slice(0, 12));
  if (head.startsWith("GIF8")) return "image/gif";
  if (head.startsWith("RIFF") && head.slice(8) === "WEBP") return "image/webp";
  return null;
}

async function downloadImage(
  ctx: Ctx,
  url: string,
  signal: AbortSignal,
): Promise<string | null> {
  const key = imageKey(url);
  try {
    if (await ctx.blobs.head(key)) return key;
  } catch {
    // Head failed; try the download anyway.
  }
  for (const variant of imageVariants(url)) {
    if (signal.aborted) return null;
    try {
      const res = await fetch(variant, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        headers: {
          "user-agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
          accept: "image/jpeg,image/png,image/webp,image/gif,*/*;q=0.5",
        },
      });
      if (!res.ok) continue;
      const bytes = new Uint8Array(await res.arrayBuffer());
      // Reject trackers/icons and anything too heavy for a phone list.
      // The floor is low: some outlets' real covers compress under 6KB.
      if (bytes.length < 3_000 || bytes.length > 4_000_000) continue;
      const headerType = (res.headers.get("content-type") ?? "")
        .split(";")[0]
        ?.trim()
        .toLowerCase();
      const contentType = sniffImageType(bytes) ??
        (headerType && IMAGE_TYPES.has(headerType) ? headerType : null);
      if (!contentType) continue;
      await ctx.blobs.put(key, bytes, { contentType });
      return key;
    } catch {
      // Try the next variant, then give up to the text cover.
    }
  }
  return null;
}

async function fetchOgImage(
  pageUrl: string,
  signal: AbortSignal,
): Promise<string | null> {
  // 知乎日报 story pages are JS shells; its API carries the image.
  const zhihu = pageUrl.match(/^https:\/\/daily\.zhihu\.com\/story\/(\d+)/);
  if (zhihu) {
    try {
      const res = await fetch(`https://daily.zhihu.com/api/4/news/${zhihu[1]}`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
        headers: { "user-agent": "Mozilla/5.0", accept: "application/json" },
      });
      if (res.ok) {
        const data = (await res.json()) as { image?: string };
        const url = usableImageUrl(data.image);
        if (url) return url;
      }
    } catch {
      return null;
    }
    return null;
  }
  try {
    const res = await fetch(pageUrl, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      headers: {
        "user-agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
        accept: "text/html,application/xhtml+xml,*/*",
      },
    });
    if (!res.ok) return null;
    const html = (await res.text()).slice(0, 800_000);
    const resolve = (raw: string | null): string | null => {
      if (!raw) return null;
      // Relative cover paths resolve against the article URL first.
      let absolute = raw.trim();
      try {
        absolute = new URL(decodeEntities(absolute), pageUrl).toString();
      } catch {
        // Keep the raw value; usableImageUrl will judge it.
      }
      return usableImageUrl(absolute);
    };
    // 1) Social-card meta: og:image (and its :url/:secure_url spellings)
    //    or twitter:image(:src) — the article's own chosen cover.
    for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
      const tagText = m[0];
      const key = tagAttr(tagText, "property") ?? tagAttr(tagText, "name") ?? "";
      if (!/^(og:image(?::(?:url|secure_url))?|twitter:image(?::src)?)$/i.test(key)) {
        continue;
      }
      const url = resolve(tagAttr(tagText, "content"));
      if (url) return url;
    }
    // 2) JSON-LD structured data: "image": "…", ["…"] or {"url": "…"}.
    for (const m of html.matchAll(
      /"image"\s*:\s*(?:"([^"]+)"|\[\s*"([^"]+)"|\{\s*"url"\s*:\s*"([^"]+)")/gi,
    )) {
      const url = resolve(m[1] ?? m[2] ?? m[3] ?? null);
      if (url) return url;
    }
    // 3) First real photo in the article body itself.
    for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
      const tagText = m[0];
      const width = Number(tagAttr(tagText, "width") ?? 0);
      if (width > 0 && width < 300) continue;
      for (const candidate of [
        tagAttr(tagText, "data-src"),
        tagAttr(tagText, "data-original"),
        tagAttr(tagText, "src"),
        srcsetBest(tagAttr(tagText, "srcset")),
      ]) {
        const url = resolve(candidate);
        if (url) return url;
      }
    }
  } catch {
    return null;
  }
  return null;
}

// Downloads every pick's lead image into blob storage, a few at a time.
// The feed's image is tried first; when the feed carried none — or its
// URL is dead/hotlink-blocked — the article page's own cover
// (og:image / JSON-LD / first body photo) is the fallback, so a piece
// that has a picture rarely ends up imageless. Failures are per-item
// and silent: the item simply renders as a text cover, never a stand-in.
async function resolveImages(
  ctx: Ctx,
  edition: EditionItem[],
  signal: AbortSignal,
): Promise<void> {
  // Soft deadline for the whole image phase: after ~120s whatever is
  // still missing stays a text cover instead of holding the refresh.
  // The edition is already saved and readable by then; covers just land
  // as they finish.
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  // Round-robin across sections （慢读 first, its covers are the page):
  // edition order used to put 慢读 last, so a tight deadline starved
  // exactly the board whose pieces are cover-led.
  const bySection = new Map<Section, EditionItem[]>();
  for (const item of edition) {
    if (item.imageBlobKey) continue;
    const list = bySection.get(item.section) ?? [];
    list.push(item);
    bySection.set(item.section, list);
  }
  const groups = (["game", "world", "china"] as Section[])
    .map((s) => bySection.get(s) ?? [])
    .filter((g) => g.length > 0);
  const queue: EditionItem[] = [];
  for (let i = 0; queue.length < groups.reduce((n, g) => n + g.length, 0); i++) {
    for (const g of groups) {
      const item = g[i];
      if (item) queue.push(item);
    }
  }
  let cursor = 0;
  const worker = async () => {
    while (cursor < queue.length && !bounded.aborted) {
      const item = queue[cursor++];
      if (!item) break;
      try {
        let blobKey: string | null = null;
        if (item.imageUrl && !bounded.aborted) {
          blobKey = await downloadImage(ctx, item.imageUrl, bounded);
        }
        if (!blobKey && !bounded.aborted) {
          const pageImage = await fetchOgImage(item.sourceUrl, bounded);
          if (pageImage && pageImage !== item.imageUrl && !bounded.aborted) {
            blobKey = await downloadImage(ctx, pageImage, bounded);
            if (blobKey) item.imageUrl = pageImage;
          }
        }
        item.imageBlobKey = blobKey;
        if (!blobKey) item.imageUrl = null;
      } catch {
        item.imageUrl = null;
        item.imageBlobKey = null;
      }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
}

async function fetchFeed(feed: Feed, signal: AbortSignal): Promise<Candidate[]> {
  if (feed.kind === "zhihu-daily") return fetchZhihuDaily(feed, signal);
  const res = await fetch(feed.url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    headers: { "user-agent": "Mozilla/5.0 (compatible; MuseNews/1.0)", accept: "application/rss+xml, application/atom+xml, text/xml, */*" },
  });
  if (!res.ok) throw new Error(`${feed.source} ${res.status}`);
  const xml = await res.text();
  return parseFeed(xml, feed);
}

function parseFeed(xml: string, feed: Feed): Candidate[] {
  const blocks = xml.match(/<(?:item|entry)[\s>][\s\S]*?<\/(?:item|entry)>/g) ?? [];
  const out: Candidate[] = [];
  for (const block of blocks.slice(0, 40)) {
    const title = cleanText(tag(block, "title"));
    const link =
      cleanText(tag(block, "link")) ||
      (block.match(/<link[^>]*href="([^"]+)"/)?.[1] ?? "");
    if (!title || !link.startsWith("http")) continue;
    const fullSummary = cleanText(
      tag(block, "description") || tag(block, "summary") || tag(block, "content"),
    );
    const summary =
      fullSummary.length > 420
        ? `${fullSummary.slice(0, 420).replace(/\s+\S*$/, "")}…`
        : fullSummary;
    const dateRaw =
      tag(block, "pubDate") || tag(block, "published") || tag(block, "updated") || tag(block, "dc:date") || tag(block, "date");
    const parsed = dateRaw ? new Date(cleanText(dateRaw)) : null;
    out.push({
      section: feed.section,
      source: feed.source,
      lang: feed.lang,
      title,
      summary,
      url: decodeEntities(link.trim()),
      publishedAt: parsed && !Number.isNaN(parsed.getTime()) ? parsed : null,
      imageUrl: extractFeedImage(block),
    });
  }
  return out;
}

function tag(block: string, name: string): string {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`));
  return m?.[1] ?? "";
}

function cleanText(raw: string): string {
  let text = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  // Descriptions often arrive as entity-escaped HTML: decode, strip tags, repeat.
  for (let i = 0; i < 3; i++) {
    const next = decodeEntities(text).replace(/<[^>]+>/g, " ");
    if (next === text) break;
    text = next;
  }
  return text.replace(/\s+/g, " ").trim();
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

// 知乎日报 has no RSS; its public JSON API lists each day's long-form
// stories. Pull the latest three days so the pool has enough depth.
async function fetchZhihuDaily(feed: Feed, signal: AbortSignal): Promise<Candidate[]> {
  const out: Candidate[] = [];
  let url: string | null = feed.url;
  for (let day = 0; day < 3 && url; day++) {
    const res: Response = await fetch(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      headers: { "user-agent": "Mozilla/5.0", accept: "application/json" },
    });
    if (!res.ok) throw new Error(`${feed.source} ${res.status}`);
    const data = (await res.json()) as {
      date?: string;
      stories?: { title?: string; url?: string; hint?: string; images?: string[] }[];
    };
    const dateRaw = data.date ?? "";
    const publishedAt = /^\d{8}$/.test(dateRaw)
      ? new Date(
          `${dateRaw.slice(0, 4)}-${dateRaw.slice(4, 6)}-${dateRaw.slice(6, 8)}T08:00:00+08:00`,
        )
      : null;
    for (const story of data.stories ?? []) {
      if (!story.title || !story.url?.startsWith("http")) continue;
      out.push({
        section: feed.section,
        source: feed.source,
        lang: feed.lang,
        title: story.title.trim(),
        summary: (story.hint ?? "").trim(),
        url: story.url,
        publishedAt,
        imageUrl: usableImageUrl(story.images?.[0] ?? null),
      });
    }
    url = /^\d{8}$/.test(dateRaw)
      ? `https://daily.zhihu.com/api/4/news/before/${dateRaw}`
      : null;
  }
  return out;
}
