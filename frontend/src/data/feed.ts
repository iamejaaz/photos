import { reactive, shallowRef } from "vue";
import { type Photo, fetchPage } from "../resources/photos";
import { hydrate } from "../vault/media";
import { settled, unlocked } from "../vault/session";
import { keptRows } from "./kept";
import { captureOrder } from "../utils";
import { errorText } from "../resources/drive";

const PAGE_SIZE = 120;
const FIRST_PAGE = 36;
const FIRST_SCREEN = 15;

export interface Feed {
  method: string;
  params: Record<string, unknown>;
  rows: Photo[];
  nextStart: number;
  hasNext: boolean;
  searchPaused?: boolean;
  total?: number;
  loading: boolean;
  loaded: boolean;
  error: string | null;
}
export function createFeed(
  method: string,
  params: Record<string, unknown> = {}
) {
  const feed = reactive<Feed>({
    method,
    params,
    rows: [],
    nextStart: 0,
    hasNext: true,
    loading: false,
    loaded: false,
    error: null,
  });

  let pending: Promise<void> | null = null;
  let generation = 0;
  let controller = new AbortController();

  function cancel() {
    generation++;
    controller.abort();
    controller = new AbortController();
    pending = null;
    refreshing = false;
    feed.loading = false;
  }

  // A kept-alive timeline can otherwise keep downloading encrypted previews
  // and restarting metadata refreshes behind Explore or Search.
  let paused = false;
  let needsRefresh = false;
  let refreshing = false;
  let provisional = false;

  function pause() {
    paused = true;
    needsRefresh ||= refreshing;
    cancel();
  }

  function resume() {
    if (!paused) return;
    paused = false;
    if (needsRefresh) {
      needsRefresh = false;
      return refresh();
    }
    if (!feed.loaded || (!feed.nextStart && feed.hasNext)) return loadMore();
  }

  function loadMore(limit?: number) {
    if (paused) return Promise.resolve();
    if (pending) return pending;
    if (!feed.hasNext) return Promise.resolve();
    const first = !feed.nextStart && !limit && !feed.params.search;
    const request = fetchMore(first ? FIRST_PAGE : limit, generation).finally(
      () => pending === request && (pending = null)
    );
    pending = request;
    if (first)
      void request.then(() => {
        if (feed.hasNext && !feed.error) void loadMore();
      });
    return request;
  }

  function setRows(rows: Photo[], append = false) {
    if (
      method === "timeline" &&
      (rows.some((row) => row.encrypted) ||
        (append && feed.rows.some((row) => row.encrypted)))
    ) {
      feed.rows = captureOrder(append ? feed.rows.concat(rows) : rows);
    } else if (append) feed.rows.push(...rows);
    else feed.rows = rows;
  }

  async function showKept(started: number) {
    const rows = await keptRows();
    if (!rows.length || started !== generation) return;
    for (const count of [FIRST_SCREEN, rows.length]) {
      const shown = rows.slice(0, count);
      await hydrate(shown, controller.signal);
      if (started !== generation) return;
      setRows(shown);
      provisional = true;
      feed.loaded = true;
    }
  }

  async function fetchMore(limit: number | undefined, started: number) {
    feed.loading = true;
    const own = method === "timeline" && !Object.keys(feed.params).length;
    try {
      if (own && !feed.nextStart) {
        const ready = unlocked.value;
        await settled();
        if (started !== generation || ready !== unlocked.value) return;
      }
      const kept =
        own && !feed.nextStart && !feed.rows.length
          ? showKept(started).catch(() => {})
          : undefined;
      const show = (rows: Photo[]) => {
        if (started !== generation || provisional) return;
        const known = new Set(feed.rows.map((row) => row.name));
        setRows(rows.filter((row) => !known.has(row.name)), true);
        feed.loaded = true;
      };
      const page = await fetchPage(
        feed.method,
        {
          ...feed.params,
          start: feed.nextStart,
          ...(limit ? { limit } : {}),
        },
        controller.signal,
        show,
        kept
      );
      if (started !== generation) return;
      if (!feed.nextStart) feed.total = page.total;
      if (provisional) {
        setRows(page.rows);
        provisional = false;
      } else {
        const known = new Set(feed.rows.map((row) => row.name));
        setRows(page.rows.filter((row) => !known.has(row.name)), true);
      }
      feed.nextStart = page.next_start;
      feed.hasNext = page.has_next;
      feed.searchPaused = page.search_paused;
      feed.error = null;
    } catch (error) {
      if (started !== generation) return;
      feed.error = errorText(error);
      feed.hasNext = false;
    } finally {
      if (started === generation) {
        pending = null;
        feed.loading = false;
        feed.loaded = true;
      }
    }
  }

  async function reload() {
    cancel();
    provisional = false;
    feed.rows = [];
    feed.nextStart = 0;
    feed.hasNext = true;
    feed.searchPaused = false;
    await loadMore();
  }

  async function refresh() {
    if (paused) {
      needsRefresh = true;
      return;
    }
    if (!feed.loaded || feed.params.search) return reload();
    cancel();
    refreshing = true;
    const started = generation;
    try {
      const page = await fetchPage(
        feed.method,
        {
          ...feed.params,
          start: 0,
          limit: Math.max(feed.rows.length, PAGE_SIZE),
        },
        controller.signal
      );
      if (started !== generation) return;
      setRows(page.rows);
      provisional = false;
      feed.total = page.total;
      feed.nextStart = page.next_start;
      feed.hasNext = page.has_next;
      feed.searchPaused = page.search_paused;
      feed.error = null;
    } catch {
      return;
    } finally {
      if (started === generation) {
        refreshing = false;
        feed.loading = false;
      }
    }
  }

  function retryMore() {
    feed.hasNext = true;
    return loadMore();
  }

  function remove(names: string[]) {
    const gone = new Set(names);
    feed.rows = feed.rows.filter((row) => !gone.has(row.name));
  }

  return { feed, loadMore, retryMore, reload, refresh, remove, cancel, pause, resume };
}
export function createStaticFeed(rows: Photo[]) {
  const handle = createFeed("static");
  Object.assign(handle.feed, { rows, hasNext: false, loaded: true });
  return { ...handle, reload: async () => {}, refresh: async () => {} };
}
export type FeedHandle = ReturnType<typeof createFeed>;
export const activeFeed = shallowRef<FeedHandle | null>(null);
export const gridNav = reactive<{
  month: string;
  jump: ((month: string, upto: number) => Promise<void>) | null;
}>({
  month: "",
  jump: null,
});
