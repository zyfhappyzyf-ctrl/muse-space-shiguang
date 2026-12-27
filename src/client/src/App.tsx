import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { api, type ApiResponse } from "./api";

type News = ApiResponse<typeof api, "listNews">;
type Item = News["items"][number];
type Section = Item["section"];

// Three top-level boards: 新闻 (split 国内 / 国外， AI mixed into both and
// tilted by reading interest), 慢读 (long-form) and 收藏 (saved stories,
// filterable by where they came from). The pager holds four pages in
// swipe order: 新闻·国内 → 新闻·国外 → 慢读 → 收藏.
type MainKey = "news" | "slow" | "fav";
const PAGES: {
  key: Section | "fav";
  main: MainKey;
  label: string;
  en: string;
  note: string;
}[] = [
  { key: "china", main: "news", label: "国内", en: "CHINA", note: "政策、民生与国内 AI" },
  { key: "world", main: "news", label: "国外", en: "WORLD", note: "海外来源 · 中文翻译与详解" },
  { key: "game", main: "slow", label: "慢读", en: "SLOW READING", note: "有嚼头的长文 · 国内七成 · 国外三成" },
  { key: "fav", main: "fav", label: "收藏", en: "SAVED", note: "" },
];
const MAIN_TABS: { key: MainKey; label: string; en: string }[] = [
  { key: "news", label: "新闻", en: "NEWS" },
  { key: "slow", label: "慢读", en: "SLOW READING" },
  { key: "fav", label: "收藏", en: "SAVED" },
];
// 收藏 sub-filter: where the saved story came from.
const FAV_FILTERS: { key: Section | "all"; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "china", label: "国内新闻" },
  { key: "world", label: "国外新闻" },
  { key: "game", label: "慢读" },
];
const ORIGIN_LABEL: Record<Section, string> = {
  china: "国内新闻",
  world: "国外新闻",
  game: "慢读",
};

// Reading memory, session side: only stories really opened this visit
// (展开详解 or 原文链接） dim immediately; the server persists those for
// next time. Merely pausing on a story in the list never marks it read.
// Keyed by source URL: a story keeps its identity across editions and in
// 收藏， where its row id differs from the edition's.
const ReadContext = createContext<{
  sessionRead: Set<string>;
  markRead: (item: Item, action: "detail" | "source") => void;
  // List dwell is recorded silently as a very weak interest signal only:
  // it never dims the story, now or on the next visit.
  markDwell: (item: Item) => void;
}>({ sessionRead: new Set(), markRead: () => {}, markDwell: () => {} });

const FavoriteContext = createContext<{
  isFav: (item: Item) => boolean;
  toggleFav: (item: Item) => void;
}>({ isFav: () => false, toggleFav: () => {} });

// A story mostly on screen for 20+ seconds counts as a dwell (weak
// interest signal only — not read, never dimmed).
function useDwell(item: Item, alreadyRead: boolean) {
  const { markDwell } = useContext(ReadContext);
  const ref = useRef<HTMLElement | null>(null);
  const doneRef = useRef(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || alreadyRead || doneRef.current) return;
    let timer: number | undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry?.isIntersecting) {
          timer = window.setTimeout(() => {
            if (!doneRef.current) {
              doneRef.current = true;
              markDwell(item);
            }
          }, 20_000);
        } else {
          window.clearTimeout(timer);
        }
      },
      { threshold: 0.6 },
    );
    observer.observe(el);
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.sourceUrl, alreadyRead]);
  return ref;
}

// Article image with graceful degradation: if the owned copy fails to
// load, the item falls back to its text-cover layout, never a broken img.
function useImage(item: Item) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [item.imageUrl]);
  return {
    src: item.imageUrl && !failed ? item.imageUrl : null,
    onError: () => setFailed(true),
  };
}

function timeLabel(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  const diffH = (Date.now() - d.getTime()) / 3600_000;
  const clock = d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  if (diffH < 1) return `${Math.max(1, Math.round(diffH * 60))} 分钟前`;
  if (diffH < 24) return `${Math.round(diffH)} 小时前 · ${clock}`;
  const day = d.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
  return `${day} ${clock}`;
}


export function App() {
  const queryClient = useQueryClient();
  const [index, setIndex] = useState(0);
  const news = useQuery({
    queryKey: ["news"],
    queryFn: () => api.listNews({}),
    // No manual refresh: the edition updates itself daily at 08:00
    // (Asia/Shanghai). While that refresh runs, poll so the new edition
    // appears on its own the moment it lands.
    refetchInterval: (query) => (query.state.data?.status.running ? 4000 : false),
  });
  const [sessionRead, setSessionRead] = useState<Set<string>>(new Set());
  const markReadMutation = useMutation({
    mutationFn: (args: { sourceUrl: string; action: "detail" | "source" | "dwell" }) =>
      api.markRead(args),
    onError: () => {},
  });
  const markDwell = (item: Item) =>
    markReadMutation.mutate({ sourceUrl: item.sourceUrl, action: "dwell" });
  const markRead = (item: Item, action: "detail" | "source") => {
    setSessionRead((prev) => {
      if (prev.has(item.sourceUrl)) return prev;
      const next = new Set(prev);
      next.add(item.sourceUrl);
      return next;
    });
    markReadMutation.mutate({ sourceUrl: item.sourceUrl, action });
  };

  // ---- 收藏 ---------------------------------------------------------------
  const favorites = useQuery({
    queryKey: ["favorites"],
    queryFn: () => api.listFavorites({}),
  });
  const [favFilter, setFavFilter] = useState<Section | "all">("all");
  // Optimistic star state by source URL, so the tap responds at once and
  // an un-saved story leaves the收藏 list immediately; the server state
  // catches up on invalidation, and a failed toggle reverts.
  const [favOverrides, setFavOverrides] = useState<Map<string, boolean>>(new Map());
  const isFav = (item: Item) => favOverrides.get(item.sourceUrl) ?? item.favorited;
  const toggleFavMutation = useMutation({
    mutationFn: (item: Item) => api.toggleFavorite({ sourceUrl: item.sourceUrl }),
    onError: (_e, item) =>
      setFavOverrides((prev) => {
        const next = new Map(prev);
        next.set(item.sourceUrl, item.favorited);
        return next;
      }),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["news"] });
      queryClient.invalidateQueries({ queryKey: ["favorites"] });
    },
  });
  const toggleFav = (item: Item) => {
    setFavOverrides((prev) => {
      const next = new Map(prev);
      next.set(item.sourceUrl, !(prev.get(item.sourceUrl) ?? item.favorited));
      return next;
    });
    toggleFavMutation.mutate(item);
  };

  const data = news.data;

  // ---- Pager -------------------------------------------------------------
  // Native horizontal scroll-snap: the three pages （国内 / 国外 / 慢读） sit
  // side by side in one scroll container that snaps a page at a time, and
  // each page scrolls vertically on its own. The browser owns the touch
  // gesture end to end, so a swipe always lands on a page. The main-tab
  // and sub-tab underlines track scroll progress: main progress moves
  // only between 国外 and 慢读， sub progress between 国内 and 国外.
  const indexRef = useRef(0);
  const lastNewsPageRef = useRef(0);
  const pagerRef = useRef<HTMLDivElement>(null);
  const mainUnderlineRef = useRef<HTMLSpanElement>(null);
  const subUnderlineRef = useRef<HTMLSpanElement>(null);
  const mainLabelRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const subLabelRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const pageRefs = useRef<(HTMLDivElement | null)[]>([]);
  const mainRectsRef = useRef<{ left: number; width: number }[] | null>(null);
  const subRectsRef = useRef<{ left: number; width: number }[] | null>(null);
  const settleTimerRef = useRef<number | undefined>(undefined);

  const reducedMotion = () =>
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // The board bar （新闻 / 慢读 / 收藏） is the very top of the page and
  // stays put; rootRef only carries the sub-row crossfade variables.
  const rootRef = useRef<HTMLDivElement>(null);

  const measureLabels = (refs: (HTMLSpanElement | null)[]) =>
    refs.map((el) =>
      el ? { left: el.offsetLeft, width: el.offsetWidth } : { left: 0, width: 0 },
    );

  const applyUnderline = (
    el: HTMLSpanElement | null,
    rects: { left: number; width: number }[],
    progress: number,
  ) => {
    if (!el) return;
    const clamped = Math.min(Math.max(progress, 0), rects.length - 1);
    const i = Math.floor(clamped);
    const f = clamped - i;
    const a = rects[i] ?? { left: 0, width: 0 };
    const b = rects[Math.min(i + 1, rects.length - 1)] ?? a;
    el.style.left = `${a.left + (b.left - a.left) * f}px`;
    el.style.width = `${a.width + (b.width - a.width) * f}px`;
  };

  // Page progress 0 （国内） → 1 （国外） → 2 （慢读） → 3 （收藏） drives both
  // underlines and the sub-row crossfade: --subp for the 国内/国外 tabs,
  // --slowp for the 慢读 note, --favp for the 收藏 filters. The row keeps
  // its height either way, so the pager never resizes mid-swipe. Main-tab
  // progress stays on 新闻 across both news pages, then steps 慢读 → 收藏.
  const applyProgress = (progress: number) => {
    if (!mainRectsRef.current) mainRectsRef.current = measureLabels(mainLabelRefs.current);
    if (!subRectsRef.current) subRectsRef.current = measureLabels(subLabelRefs.current);
    applyUnderline(mainUnderlineRef.current, mainRectsRef.current, progress - 1);
    applyUnderline(subUnderlineRef.current, subRectsRef.current, progress);
    const root = rootRef.current;
    if (!root) return;
    root.style.setProperty("--subp", String(Math.min(1, Math.max(0, 2 - progress))));
    root.style.setProperty(
      "--slowp",
      String(Math.min(1, Math.max(0, 1 - Math.abs(progress - 2)))),
    );
    root.style.setProperty("--favp", String(Math.min(1, Math.max(0, progress - 2))));
  };

  // Runs once scrolling comes to rest: adopt the page we landed on and
  // reset every other page to its top, so each section is entered fresh.
  const settle = () => {
    const pager = pagerRef.current;
    if (!pager || pager.clientWidth === 0) return;
    const landed = Math.min(
      Math.max(Math.round(pager.scrollLeft / pager.clientWidth), 0),
      PAGES.length - 1,
    );
    if (landed !== indexRef.current) {
      indexRef.current = landed;
      setIndex(landed);
      if (landed < 2) lastNewsPageRef.current = landed;
    }
    pageRefs.current.forEach((page, i) => {
      if (page && i !== landed && page.scrollTop !== 0) page.scrollTop = 0;
    });
    applyProgress(landed);
  };

  const onPagerScroll = () => {
    const pager = pagerRef.current;
    if (!pager || pager.clientWidth === 0) return;
    applyProgress(pager.scrollLeft / pager.clientWidth);
    window.clearTimeout(settleTimerRef.current);
    settleTimerRef.current = window.setTimeout(settle, 120);
  };

  const goToPage = (i: number) => {
    const pager = pagerRef.current;
    if (!pager) return;
    if (i === indexRef.current) {
      pageRefs.current[i]?.scrollTo({
        top: 0,
        behavior: reducedMotion() ? "auto" : "smooth",
      });
      return;
    }
    const target = pageRefs.current[i];
    if (target) target.scrollTop = 0;
    indexRef.current = i;
    setIndex(i);
    if (i < 2) lastNewsPageRef.current = i;
    pager.scrollTo({
      left: i * pager.clientWidth,
      behavior: reducedMotion() ? "auto" : "smooth",
    });
  };

  const onMainTabClick = (key: MainKey) => {
    if (key === "slow") goToPage(2);
    else if (key === "fav") goToPage(3);
    else goToPage(indexRef.current < 2 ? indexRef.current : lastNewsPageRef.current);
  };

  useLayoutEffect(() => {
    mainRectsRef.current = measureLabels(mainLabelRefs.current);
    subRectsRef.current = measureLabels(subLabelRefs.current);
    applyProgress(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const pager = pagerRef.current;
    const onScrollEnd = () => {
      window.clearTimeout(settleTimerRef.current);
      settle();
    };
    pager?.addEventListener("scrollend", onScrollEnd);
    const onResize = () => {
      mainRectsRef.current = null;
      subRectsRef.current = null;
      if (pager) pager.scrollLeft = indexRef.current * pager.clientWidth;
      applyProgress(indexRef.current);
    };
    window.addEventListener("resize", onResize);
    document.fonts?.ready.then(() => {
      mainRectsRef.current = null;
      subRectsRef.current = null;
      applyProgress(indexRef.current);
    });
    return () => {
      pager?.removeEventListener("scrollend", onScrollEnd);
      window.removeEventListener("resize", onResize);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const items = data?.items ?? [];
  const loadingFirst = news.isPending && items.length === 0;
  const activeMain = PAGES[index]?.main ?? "news";

  return (
    <ReadContext.Provider value={{ sessionRead, markRead, markDwell }}>
    <FavoriteContext.Provider value={{ isFav, toggleFav }}>
    <div
      ref={rootRef}
      style={{ "--subp": 1, "--slowp": 0, "--favp": 0 } as CSSProperties}
      className="flex h-dvh flex-col overflow-hidden overscroll-none bg-[var(--bg)] text-[var(--text)]"
    >
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      {/* Extra top padding: on the phone the shell's own chrome overlaps
          the very top of the page and was clipping the board bar's
          labels; the safe-area scrim alone does not clear it. */}
      <header className="mx-auto w-full max-w-3xl px-5 pt-4 sm:px-8">
        {/* Three boards: 新闻 / 慢读 / 收藏， spread evenly across the bar. */}
        <nav aria-label="板块">
          <div className="relative flex items-end border-y border-[var(--border)]">
            {MAIN_TABS.map((t, i) => (
              <button
                key={t.key}
                type="button"
                aria-label={`查看${t.label}`}
                aria-pressed={activeMain === t.key}
                onClick={() => onMainTabClick(t.key)}
                className={`flex flex-1 items-baseline justify-center gap-2 py-3 whitespace-nowrap transition-colors ${
                  activeMain === t.key ? "text-[var(--text)]" : "text-[var(--dim)]"
                }`}
              >
                <span
                  ref={(el) => {
                    mainLabelRefs.current[i] = el;
                  }}
                  className={`font-serif-cn inline-block text-[22px] leading-none ${
                    activeMain === t.key ? "font-black" : "font-bold"
                  }`}
                >
                  {t.label}
                </span>
                <span className="font-serif-en hidden text-[10px] tracking-[0.25em] text-[var(--dim)] sm:inline">
                  {t.en}
                </span>
              </button>
            ))}
            <span
              ref={mainUnderlineRef}
              aria-hidden="true"
              className="pointer-events-none absolute -bottom-px h-[3px] bg-[var(--accent)]"
              style={{ left: 0, width: 0 }}
            />
          </div>
        </nav>

        {/* Sub row: 国内/国外 under 新闻， crossfading to the 慢读 note and
            then the 收藏 filters. Fixed height either way so the pager
            never resizes mid-swipe. */}
        <div className="relative h-11">
          <nav
            aria-label="新闻范围"
            aria-hidden={activeMain !== "news"}
            inert={activeMain !== "news"}
            className="absolute inset-0"
            style={{ opacity: "var(--subp, 1)" }}
          >
            <div className="relative flex h-full items-center gap-6">
              {PAGES.slice(0, 2).map((p, i) => (
                <button
                  key={p.key}
                  type="button"
                  aria-label={`查看${p.label}新闻`}
                  aria-pressed={index === i}
                  onClick={() => goToPage(i)}
                  className={`py-2 text-sm tracking-[0.2em] whitespace-nowrap transition-colors ${
                    index === i ? "font-semibold text-[var(--text)]" : "text-[var(--dim)]"
                  }`}
                >
                  <span
                    ref={(el) => {
                      subLabelRefs.current[i] = el;
                    }}
                    className="inline-block"
                  >
                    {p.label}
                  </span>
                </button>
              ))}
              <span className="ml-auto hidden text-xs text-[var(--dim)] sm:inline">
                {PAGES[index]?.note}
              </span>
              <span
                ref={subUnderlineRef}
                aria-hidden="true"
                className="pointer-events-none absolute bottom-1 h-[2px] bg-[var(--text)]"
                style={{ left: 0, width: 0 }}
              />
            </div>
          </nav>
          <div
            aria-hidden={activeMain !== "slow"}
            className="pointer-events-none absolute inset-0 flex items-center justify-between text-xs tracking-wide text-[var(--dim)]"
            style={{ opacity: "var(--slowp, 0)" }}
          >
            <span>有嚼头的长文，不是新闻</span>
            <span className="hidden sm:inline">国内七成 · 国外三成 · 按你的阅读慢慢调整</span>
          </div>
          <nav
            aria-label="收藏分类"
            aria-hidden={activeMain !== "fav"}
            inert={activeMain !== "fav"}
            className="absolute inset-0"
            style={{ opacity: "var(--favp, 0)" }}
          >
            <div className="flex h-full items-center gap-5">
              {FAV_FILTERS.map((f) => (
                <button
                  key={f.key}
                  type="button"
                  aria-label={`只看收藏的${f.label}`}
                  aria-pressed={favFilter === f.key}
                  onClick={() => setFavFilter(f.key)}
                  className={`py-2 text-sm tracking-[0.15em] whitespace-nowrap transition-colors ${
                    favFilter === f.key
                      ? "font-semibold text-[var(--text)] underline decoration-[var(--accent)] decoration-2 underline-offset-8"
                      : "text-[var(--dim)]"
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </nav>
        </div>

        {/* Refresh honesty line: only while an update is running or the
            last one failed, so a stale edition never silently poses as
            today's. No date/update row comes back — this is one quiet
            line, gone again once a fresh edition lands. */}
        {data?.status.running ? (
          <p className="pb-2 text-xs tracking-wide text-[var(--dim)]">
            正在更新今日版面，好了会自动换上。
          </p>
        ) : data?.status.error ? (
          <p className="pb-2 text-xs tracking-wide text-[var(--accent)]">
            这次更新没成功，明早 8 点会再试。
          </p>
        ) : null}
      </header>

      {/* Pages: one horizontal snap-scroll strip, one section per screen.
          Each page carries an opaque background so a neighbouring section
          can never ghost through mid-swipe. */}
      <div
        ref={pagerRef}
        onScroll={onPagerScroll}
        className="flex min-h-0 flex-1 snap-x snap-mandatory overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {PAGES.map((p, i) =>
          p.key === "fav" ? (
            <FavoritesPage
              key={p.key}
              items={(favorites.data?.items ?? []).filter(
                (item) =>
                  isFav(item) && (favFilter === "all" || item.section === favFilter),
              )}
              total={(favorites.data?.items ?? []).filter((item) => isFav(item)).length}
              loading={favorites.isPending}
              isError={favorites.isError}
              active={index === i}
              pageRef={(el) => {
                pageRefs.current[i] = el;
              }}
            />
          ) : (
            <PageContent
              key={p.key}
              page={p}
              items={items.filter((item) => item.section === p.key)}
              hasAny={items.length > 0}
              loadingFirst={loadingFirst}
              isError={news.isError}
              active={index === i}
              pageRef={(el) => {
                pageRefs.current[i] = el;
              }}
            />
          ),
        )}
      </div>
    </div>
    </FavoriteContext.Provider>
    </ReadContext.Provider>
  );
}

// One pager page: its own vertical scroll and an opaque background.
function PageShell({
  active,
  pageRef,
  children,
}: {
  active: boolean;
  pageRef: (el: HTMLDivElement | null) => void;
  children: ReactNode;
}) {
  return (
    <div
      ref={pageRef}
      aria-hidden={!active}
      inert={!active}
      // overscroll-y-contain only: containing the x axis too would stop a
      // horizontal drag from chaining from this page to the pager, and the
      // swipe would never turn the page.
      className="h-full w-full flex-none snap-start snap-always overflow-y-auto overscroll-y-contain bg-[var(--bg)]"
    >
      <div className="pb-safe">
        <main className="mx-auto w-full max-w-3xl px-5 pb-14 sm:px-8">{children}</main>
      </div>
    </div>
  );
}

function PageContent({
  page,
  items,
  hasAny,
  loadingFirst,
  isError,
  active,
  pageRef,
}: {
  page: (typeof PAGES)[number];
  items: Item[];
  hasAny: boolean;
  loadingFirst: boolean;
  isError: boolean;
  active: boolean;
  pageRef: (el: HTMLDivElement | null) => void;
}) {
  // Cumulative feed: newest edition on top, older days below under date
  // dividers, each day keeping its own lead story and ranking.
  const sorted = [...items].sort((a, b) => {
    const ea = a.editionAt ? new Date(a.editionAt).getTime() : 0;
    const eb = b.editionAt ? new Date(b.editionAt).getTime() : 0;
    return eb - ea || a.rank - b.rank;
  });
  const groups: { key: string; label: string; items: Item[] }[] = [];
  for (const item of sorted) {
    const key = item.editionAt
      ? new Date(item.editionAt).toLocaleDateString("zh-CN")
      : "earlier";
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.items.push(item);
    else groups.push({ key, label: editionLabel(item.editionAt), items: [item] });
  }
  const isSlow = page.main === "slow";
  return (
    <PageShell active={active} pageRef={pageRef}>
      {loadingFirst && (
        <div className="py-20 text-center">
          <p className="font-serif-cn text-lg">正在排版今日的报纸…</p>
          <p className="mt-2 text-sm text-[var(--dim)]">
            从 BBC、卫报、NPR 等海外媒体和国内媒体抓取最新报道，再挑一版慢读长文，第一次需要一两分钟。
          </p>
        </div>
      )}

      {isError && !hasAny && (
        <div className="py-20 text-center">
          <p className="font-serif-cn text-lg">这一版没能印出来。</p>
          <p className="mt-2 text-sm text-[var(--dim)]">网络或新闻源出了问题，每天早上 8 点会自动更新一版。</p>
        </div>
      )}

      {!loadingFirst && !hasAny && !isError && (
        <div className="py-20 text-center">
          <p className="font-serif-cn text-lg">还没有新闻。</p>
          <p className="mt-2 text-sm text-[var(--dim)]">每天早上 8 点自动更新一版，国内、国外、慢读各 10 篇。</p>
        </div>
      )}

      {hasAny && sorted.length === 0 && (
        <p className="py-20 text-center text-sm text-[var(--dim)]">
          这一板块暂时还没有内容。
        </p>
      )}

      {groups.map((group, gi) => {
        const [lead, ...rest] = group.items;
        if (!lead) return null;
        return (
          <section key={group.key} aria-label={group.label}>
            <EditionDivider label={group.label} first={gi === 0} />
            {isSlow ? (
              <SlowLead item={lead} label={gi === 0 ? "今日慢读" : "慢读"} />
            ) : (
              <NewsLead item={lead} page={page} />
            )}
            <div>
              {rest.map((item, i) =>
                isSlow ? (
                  <SlowRow key={item.sourceUrl} item={item} />
                ) : (
                  <NewsRow key={item.sourceUrl} item={item} number={i + 2} />
                ),
              )}
            </div>
          </section>
        );
      })}
    </PageShell>
  );
}

// Date line between editions in the cumulative feed: 今天 / 昨天 /
// M月d日 · 星期X, so scrolling down reads as flipping back through days.
function editionLabel(iso: string | null): string {
  if (!iso) return "更早";
  const d = new Date(iso);
  const startOfDay = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate());
  const days = Math.round(
    (startOfDay(new Date()).getTime() - startOfDay(d).getTime()) / 86_400_000,
  );
  const date = d.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
  const weekday = d.toLocaleDateString("zh-CN", { weekday: "long" });
  if (days <= 0) return `今天 · ${date}`;
  if (days === 1) return `昨天 · ${date}`;
  return `${date} · ${weekday}`;
}

function EditionDivider({ label, first }: { label: string; first: boolean }) {
  return (
    <div
      className={`flex items-center gap-4 ${first ? "pt-5" : "mt-12 border-t-2 border-[var(--text)] pt-5"}`}
    >
      <span className="font-serif-cn text-sm font-bold tracking-[0.25em]">{label}</span>
      <span aria-hidden="true" className="h-px flex-1 bg-[var(--border)]" />
    </div>
  );
}

// 收藏： saved stories newest first, each labelled with where it came from
// （国内新闻 / 国外新闻 / 慢读） and rendered in that board's row style.
// Snapshots keep title, summary, 原文 and cached 详解 after the edition
// moves on; tapping the star again removes the piece.
function FavoritesPage({
  items,
  total,
  loading,
  isError,
  active,
  pageRef,
}: {
  items: Item[];
  total: number;
  loading: boolean;
  isError: boolean;
  active: boolean;
  pageRef: (el: HTMLDivElement | null) => void;
}) {
  return (
    <PageShell active={active} pageRef={pageRef}>
      {loading && (
        <p className="py-20 text-center text-sm text-[var(--dim)]">正在打开收藏…</p>
      )}
      {isError && !loading && (
        <p className="py-20 text-center text-sm text-[var(--dim)]">
          收藏没能打开，稍后再试。
        </p>
      )}
      {!loading && !isError && total === 0 && (
        <div className="py-20 text-center">
          <p className="font-serif-cn text-lg">还没有收藏。</p>
          <p className="mt-2 text-sm text-[var(--dim)]">
            看到想留下的文章，点它右下角的星标，就会收进这里。
          </p>
        </div>
      )}
      {!loading && !isError && total > 0 && items.length === 0 && (
        <p className="py-20 text-center text-sm text-[var(--dim)]">
          这一类还没有收藏。
        </p>
      )}
      <div>
        {items.map((item, i) =>
          item.section === "game" ? (
            <SlowRow key={item.sourceUrl} item={item} originLabel={ORIGIN_LABEL[item.section]} />
          ) : (
            <NewsRow
              key={item.sourceUrl}
              item={item}
              number={i + 1}
              originLabel={ORIGIN_LABEL[item.section]}
            />
          ),
        )}
      </div>
    </PageShell>
  );
}

// ---- Shared bits ----------------------------------------------------------

function TagChip({ label }: { label: string }) {
  return (
    <span className="inline-block bg-[var(--accent)] px-2 py-0.5 text-[11px] font-semibold tracking-[0.2em] text-[var(--on-accent)]">
      {label}
    </span>
  );
}

function RelatedLine({ item, read }: { item: Item; read: boolean }) {
  if (!item.relatedTag || read) return null;
  return (
    <p className="mt-2 text-xs text-[var(--accent)]">
      与你关注的「{item.relatedTag}」相关
    </p>
  );
}

function OriginalTitle({ item }: { item: Item }) {
  if (!item.hasDetail || item.titleOriginal === item.titleZh) return null;
  return (
    <p className="font-serif-en mt-1.5 text-xs leading-relaxed text-[var(--dim)] italic">
      {item.titleOriginal}
    </p>
  );
}

function MetaRow({
  item,
  detail,
  showTag = false,
}: {
  item: Item;
  detail: DetailState;
  showTag?: boolean;
}) {
  const { markRead } = useContext(ReadContext);
  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--dim)]">
      <a
        href={item.sourceUrl}
        target="_blank"
        rel="noreferrer"
        onClick={() => markRead(item, "source")}
        aria-label={`在 ${item.sourceName} 阅读原文：${item.titleZh}`}
        className="py-1 font-semibold text-[var(--text)] underline decoration-[var(--border)] underline-offset-4"
      >
        {item.sourceName} 原文
      </a>
      <span>{timeLabel(item.publishedAt)}</span>
      {showTag && item.tags[0] && (
        <span className="border border-[var(--border)] px-2 py-0.5 tracking-widest">
          {item.tags[0]}
        </span>
      )}
      <span className="ml-auto flex items-center gap-2">
        <FavoriteButton item={item} />
        {item.hasDetail && <DetailButton detail={detail} />}
      </span>
    </div>
  );
}

// Quiet star at the foot of every story: tap to收藏， tap again to remove.
// Filled accent when saved, hairline outline when not.
function FavoriteButton({ item }: { item: Item }) {
  const { isFav, toggleFav } = useContext(FavoriteContext);
  const saved = isFav(item);
  return (
    <button
      type="button"
      aria-label={saved ? `取消收藏：${item.titleZh}` : `收藏：${item.titleZh}`}
      aria-pressed={saved}
      onClick={() => toggleFav(item)}
      className={`flex h-8 w-8 items-center justify-center rounded-full border transition-colors ${
        saved
          ? "border-[var(--accent)] text-[var(--accent)]"
          : "border-[var(--border)] text-[var(--dim)]"
      }`}
    >
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill={saved ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M12 3.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.6 9.7l5.8-.8L12 3.6z" />
      </svg>
    </button>
  );
}

function OriginLine({ label }: { label?: string }) {
  if (!label) return null;
  return (
    <p className="mb-2 text-[11px] tracking-[0.3em] text-[var(--accent)]">{label}</p>
  );
}

// The cover and headline are the natural tap targets, so they open the
// story: the in-page 详解 when the item has one, otherwise the original
// article. (Before this, only the small 原文 link and 展开详解 button
// responded, and tapping a headline did nothing.)
function ArticleOpen({
  item,
  detail,
  className = "",
  cover = false,
  children,
}: {
  item: Item;
  detail: DetailState;
  className?: string;
  cover?: boolean;
  children: ReactNode;
}) {
  const { markRead } = useContext(ReadContext);
  const cls = `min-h-0 cursor-pointer text-left transition-opacity active:opacity-60 ${className}`;
  if (item.hasDetail) {
    return (
      <button
        type="button"
        aria-expanded={detail.expanded}
        aria-label={`${detail.expanded ? "收起详解" : cover ? "点开封面看详解" : "点开详解"}：${item.titleZh}`}
        onClick={detail.toggle}
        className={cls}
      >
        {children}
      </button>
    );
  }
  return (
    <a
      href={item.sourceUrl}
      target="_blank"
      rel="noreferrer"
      onClick={() => markRead(item, "source")}
      aria-label={`${cover ? "点开封面打开原文" : "打开原文"}：${item.titleZh}`}
      className={cls}
    >
      {children}
    </a>
  );
}

// Same event as reported by other outlets, as a small tinted card: each
// outlet's emphasis in one line, with its own original link. Only outlets
// actually found in the feeds are listed.
function Perspectives({ item }: { item: Item }) {
  const { markRead } = useContext(ReadContext);
  if (item.perspectives.length === 0) return null;
  return (
    <div className="mt-4 rounded-xl bg-[var(--tint)] px-4 py-3.5">
      <p className="text-[11px] tracking-[0.3em] text-[var(--dim)]">多视角 · 其他媒体怎么报</p>
      <ul className="mt-2.5 space-y-2.5">
        {item.perspectives.map((p) => (
          <li key={p.sourceUrl} className="text-[13px] leading-relaxed">
            <a
              href={p.sourceUrl}
              target="_blank"
              rel="noreferrer"
              onClick={() => markRead(item, "source")}
              aria-label={`在 ${p.sourceName} 阅读相关报道：${p.titleOriginal}`}
              className="font-semibold text-[var(--text)] underline decoration-[var(--border)] underline-offset-4"
            >
              {p.sourceName}
            </a>
            <span className="text-[var(--dim)]"> — {p.angleZh}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---- 新闻：现代杂志 --------------------------------------------------------
// Lead story: big original photo (or a tinted text cover when the article
// has none), red tag chip, heavy serif headline, clear size hierarchy.
function NewsLead({ item, page }: { item: Item; page: (typeof PAGES)[number] }) {
  const detail = useDetail(item);
  const { sessionRead } = useContext(ReadContext);
  const read = item.read || sessionRead.has(item.sourceUrl);
  const dwellRef = useDwell(item, read);
  const image = useImage(item);
  const tag = item.tags[0];
  return (
    <article ref={dwellRef} className="feed-item pt-5">
      <ArticleOpen item={item} detail={detail} cover className="block w-full">
        {image.src ? (
          <figure>
            <img
              src={image.src}
              alt=""
              loading="lazy"
              decoding="async"
              onError={image.onError}
              className={`aspect-[16/10] w-full rounded-2xl object-cover ${read ? "opacity-60 saturate-50" : ""}`}
            />
            <figcaption className="mt-1.5 text-right text-[11px] text-[var(--dim)]">
              图 · {item.sourceName}
            </figcaption>
          </figure>
        ) : (
          <div className="rounded-2xl bg-[var(--tint)] px-6 py-8">
            <p className="font-serif-en text-[11px] tracking-[0.35em] text-[var(--dim)]">
              {page.en} · {item.sourceName}
            </p>
            <p className="font-serif-cn mt-3 text-[15px] leading-relaxed text-[var(--dim)]">
              {item.summaryZh}
            </p>
          </div>
        )}
      </ArticleOpen>
      <div className="mt-4 flex items-center gap-3">
        {tag && <TagChip label={tag} />}
        <span className="text-xs tracking-[0.3em] text-[var(--accent)]">
          {page.label}头条{read && <span className="ml-3 tracking-normal text-[var(--dim)]">已读</span>}
        </span>
      </div>
      <h1
        className={`font-serif-cn mt-3 text-[27px] leading-snug font-black sm:text-4xl sm:leading-tight ${read ? "opacity-55" : ""}`}
      >
        <ArticleOpen item={item} detail={detail}>
          {item.titleZh}
        </ArticleOpen>
      </h1>
      <RelatedLine item={item} read={read} />
      <OriginalTitle item={item} />
      {image.src && item.summaryZh && (
        <p className="mt-3 text-[15px] leading-relaxed text-[var(--dim)]">{item.summaryZh}</p>
      )}
      {item.whyImportant && (
        <p className="mt-3 border-l-2 border-[var(--accent)] pl-3 text-sm leading-relaxed">
          <span className="mr-2 font-semibold text-[var(--accent)]">为什么重要</span>
          {item.whyImportant}
        </p>
      )}
      <MetaRow item={item} detail={detail} />
      <Perspectives item={item} />
      {item.hasDetail && <DetailPanel item={item} detail={detail} />}
    </article>
  );
}

function NewsRow({
  item,
  number,
  originLabel,
}: {
  item: Item;
  number: number;
  originLabel?: string;
}) {
  const detail = useDetail(item);
  const { sessionRead } = useContext(ReadContext);
  const read = item.read || sessionRead.has(item.sourceUrl);
  const dwellRef = useDwell(item, read);
  const image = useImage(item);
  return (
    <article ref={dwellRef} className="feed-item-sm border-t border-[var(--border)] py-5 first:mt-6">
      <OriginLine label={originLabel} />
      <div className="flex gap-4">
        <div className="min-w-0 flex-1">
          <h3
            className={`font-serif-cn text-[17px] leading-snug font-bold ${read ? "opacity-50" : ""}`}
          >
            <ArticleOpen item={item} detail={detail}>
              {item.titleZh}
            </ArticleOpen>
            {read && (
              <span className="ml-2 align-middle text-[11px] font-normal tracking-widest text-[var(--dim)]">
                已读
              </span>
            )}
          </h3>
          <RelatedLine item={item} read={read} />
          <OriginalTitle item={item} />
          {item.summaryZh && (
            <p className="mt-2 line-clamp-3 text-sm leading-relaxed text-[var(--dim)]">
              {item.summaryZh}
            </p>
          )}
          {item.whyImportant && (
            <p className="mt-2 text-[13px] leading-relaxed">
              <span className="mr-2 font-semibold text-[var(--accent)]">为什么重要</span>
              {item.whyImportant}
            </p>
          )}
        </div>
        {image.src ? (
          <ArticleOpen item={item} detail={detail} cover className="shrink-0">
            <img
              src={image.src}
              alt=""
              loading="lazy"
              decoding="async"
              onError={image.onError}
              className={`h-24 w-28 rounded-xl object-cover sm:h-28 sm:w-40 ${read ? "opacity-60 saturate-50" : ""}`}
            />
          </ArticleOpen>
        ) : (
          <span
            aria-hidden="true"
            className="font-serif-en w-10 shrink-0 text-right text-2xl font-bold text-[var(--tint-2)]"
          >
            {String(number).padStart(2, "0")}
          </span>
        )}
      </div>
      <MetaRow item={item} detail={detail} />
      <Perspectives item={item} />
      {item.hasDetail && <DetailPanel item={item} detail={detail} />}
    </article>
  );
}

// ---- 慢读：日系文艺 --------------------------------------------------------
// Generous whitespace, hairlines, vertical-text accent, gentle rhythm.
// Imageless pieces lean on typography alone.
function SlowLead({ item, label = "今日慢读" }: { item: Item; label?: string }) {
  const detail = useDetail(item);
  const { sessionRead } = useContext(ReadContext);
  const read = item.read || sessionRead.has(item.sourceUrl);
  const dwellRef = useDwell(item, read);
  const image = useImage(item);
  return (
    <article ref={dwellRef} className="feed-item relative pt-8">
      <span
        aria-hidden="true"
        className="vertical-text absolute top-8 right-0 hidden text-[11px] text-[var(--dim)] sm:block"
      >
        有嚼头的长文
      </span>
      <p className="text-xs tracking-[0.35em] text-[var(--accent)]">
        {label}
        {read && <span className="ml-3 tracking-normal text-[var(--dim)]">已读</span>}
      </p>
      <ArticleOpen item={item} detail={detail} cover className="mt-5 block w-full">
        {image.src ? (
          <img
            src={image.src}
            alt=""
            loading="lazy"
            decoding="async"
            onError={image.onError}
            className={`aspect-[16/9] w-full rounded-2xl object-cover ${read ? "opacity-60 saturate-50" : ""}`}
          />
        ) : (
          <div className="rounded-2xl bg-[var(--tint)] px-6 py-10 text-center">
            <p className="font-serif-cn text-lg leading-relaxed text-[var(--dim)]">
              {item.summaryZh}
            </p>
          </div>
        )}
      </ArticleOpen>
      <h1
        className={`font-serif-cn mt-6 max-w-xl text-[25px] leading-snug font-black sm:text-[32px] ${read ? "opacity-55" : ""}`}
      >
        <ArticleOpen item={item} detail={detail}>
          {item.titleZh}
        </ArticleOpen>
      </h1>
      <RelatedLine item={item} read={read} />
      <OriginalTitle item={item} />
      {image.src && item.summaryZh && (
        <p className="mt-3 max-w-xl text-[15px] leading-[1.9] text-[var(--dim)]">
          {item.summaryZh}
        </p>
      )}
      {item.whyImportant && (
        <p className="mt-3 max-w-xl text-sm leading-relaxed">
          <span className="mr-2 font-semibold text-[var(--accent)]">为什么值得读</span>
          {item.whyImportant}
        </p>
      )}
      <MetaRow item={item} detail={detail} showTag />
      {item.hasDetail && <DetailPanel item={item} detail={detail} />}
    </article>
  );
}

function SlowRow({ item, originLabel }: { item: Item; originLabel?: string }) {
  const detail = useDetail(item);
  const { sessionRead } = useContext(ReadContext);
  const read = item.read || sessionRead.has(item.sourceUrl);
  const dwellRef = useDwell(item, read);
  const image = useImage(item);
  return (
    <article ref={dwellRef} className="feed-item border-t border-[var(--border)] py-7 first:mt-4">
      <OriginLine label={originLabel} />
      {/* Every 慢读 piece with an original image gets a proper cover,
          full width like the lead; imageless pieces stay pure typography
          (no stand-in picture is ever invented for them). */}
      {image.src && (
        <ArticleOpen item={item} detail={detail} cover className="mb-5 block w-full">
          <img
            src={image.src}
            alt=""
            loading="lazy"
            decoding="async"
            onError={image.onError}
            className={`aspect-[16/9] w-full rounded-2xl object-cover ${read ? "opacity-60 saturate-50" : ""}`}
          />
        </ArticleOpen>
      )}
      <p className="text-[11px] tracking-[0.3em] text-[var(--dim)]">
        {item.tags[0] && <span className="text-[var(--accent)]">{item.tags[0]}</span>}
        {item.tags[0] && <span className="mx-2">·</span>}
        {item.sourceName}
      </p>
      <h3
        className={`font-serif-cn mt-2.5 text-[19px] leading-snug font-bold ${read ? "opacity-50" : ""}`}
      >
        <ArticleOpen item={item} detail={detail}>
          {item.titleZh}
        </ArticleOpen>
        {read && (
          <span className="ml-2 align-middle text-[11px] font-normal tracking-widest text-[var(--dim)]">
            已读
          </span>
        )}
      </h3>
      <RelatedLine item={item} read={read} />
      <OriginalTitle item={item} />
      {item.summaryZh && (
        <p className="mt-2.5 line-clamp-3 text-sm leading-[1.85] text-[var(--dim)]">
          {item.summaryZh}
        </p>
      )}
      {item.whyImportant && (
        <p className="mt-2.5 text-[13px] leading-relaxed">
          <span className="mr-2 font-semibold text-[var(--accent)]">为什么值得读</span>
          {item.whyImportant}
        </p>
      )}
      <MetaRow item={item} detail={detail} />
      {item.hasDetail && <DetailPanel item={item} detail={detail} />}
    </article>
  );
}

// ---- 展开详解 --------------------------------------------------------------
// Detailed Chinese long summary of the original article, fetched on first
// expand and cached server-side on the row.
function useDetail(item: Item) {
  const queryClient = useQueryClient();
  const { markRead } = useContext(ReadContext);
  const [expanded, setExpanded] = useState(false);
  const [fetched, setFetched] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const expand = useMutation({
    mutationFn: () => api.expandDetail({ sourceUrl: item.sourceUrl }),
    onSuccess: (res) => {
      setFetched(res.detailZh);
      setError(null);
      queryClient.invalidateQueries({ queryKey: ["news"] });
      queryClient.invalidateQueries({ queryKey: ["favorites"] });
    },
    onError: (e) =>
      setError(e instanceof Error && e.message ? e.message : "详解没能生成，稍后再试一次。"),
  });
  const detail = fetched ?? item.detailZh;
  const toggle = () => {
    if (expanded) {
      setExpanded(false);
      return;
    }
    setExpanded(true);
    markRead(item, "detail");
    if (!detail && !expand.isPending) expand.mutate();
  };
  const retry = () => {
    setError(null);
    expand.mutate();
  };
  return { expanded, toggle, retry, detail, pending: expand.isPending, error };
}

type DetailState = ReturnType<typeof useDetail>;

function DetailButton({ detail }: { detail: DetailState }) {
  return (
    <button
      type="button"
      aria-label={detail.expanded ? "收起详解" : "展开详解，阅读中文长摘要"}
      aria-expanded={detail.expanded}
      onClick={detail.toggle}
      className={`rounded-full border px-3.5 py-1 text-xs tracking-widest transition-colors ${
        detail.expanded
          ? "border-[var(--text)] bg-[var(--text)] text-[var(--bg)]"
          : "border-[var(--border)] text-[var(--dim)]"
      }`}
    >
      {detail.pending ? "整理中…" : detail.expanded ? "收起详解" : "展开详解"}
    </button>
  );
}

function DetailPanel({ item, detail }: { item: Item; detail: DetailState }) {
  const { markRead } = useContext(ReadContext);
  if (!detail.expanded) return null;
  return (
    <div className="mt-5 rounded-2xl bg-[var(--surface)] px-5 py-5 ring-1 ring-[var(--border)]">
      <p className="text-xs tracking-[0.3em] text-[var(--accent)]">详解 · 中文长摘要</p>
      {detail.pending && !detail.detail && (
        <p className="mt-3 text-sm leading-relaxed text-[var(--dim)]">
          正在阅读 {item.sourceName} 的原文并整理成中文详解，第一次展开需要十几秒…
        </p>
      )}
      {detail.error && !detail.detail && (
        <div className="mt-3">
          <p className="text-sm leading-relaxed text-[var(--dim)]">{detail.error}</p>
          <button
            type="button"
            aria-label="重试生成详解"
            onClick={detail.retry}
            disabled={detail.pending}
            className="mt-2 text-xs tracking-widest text-[var(--text)] underline decoration-[var(--border)] underline-offset-4 disabled:opacity-40"
          >
            再试一次
          </button>
        </div>
      )}
      {detail.detail && (
        <>
          <div className="mt-3 space-y-4">
            {detail.detail.split(/\n\n+/).map((block, i) => {
              const m = block.match(/^【(.+?)】\n([\s\S]*)$/);
              if (m) {
                return (
                  <div key={i}>
                    <h4 className="font-serif-cn text-[15px] font-bold">{m[1]}</h4>
                    <p className="mt-1 text-[15px] leading-[1.85]">{m[2]}</p>
                  </div>
                );
              }
              return (
                <p key={i} className="text-[15px] leading-[1.85]">
                  {block}
                </p>
              );
            })}
          </div>
          <p className="mt-4 text-xs leading-relaxed text-[var(--dim)]">
            以上是基于 {item.sourceName} 原文整理的中文长摘要，不是逐字翻译或全文转载；完整原文见{" "}
            <a
              href={item.sourceUrl}
              target="_blank"
              rel="noreferrer"
              onClick={() => markRead(item, "source")}
              aria-label={`在 ${item.sourceName} 阅读完整原文`}
              className="font-semibold text-[var(--text)] underline decoration-[var(--border)] underline-offset-4"
            >
              {item.sourceName} 原文
            </a>
            。
          </p>
        </>
      )}
    </div>
  );
}
