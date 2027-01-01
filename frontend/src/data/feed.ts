import { reactive, shallowRef, watch } from "vue";
import { FIRST_PAGE, type Photo, fetchPage } from "../resources/photos";
import { hold, hydrateSaved } from "../vault/media";
import { settled, unlocked } from "../vault/session";
import { keptRows } from "./kept";
import { captureOrder, timeOf as takenAt } from "../utils";
import { errorText } from "../resources/drive";
import { lateRead } from "../native/offline";

const PAGE_SIZE = 120;
const OWN_PAGE = 480;
const FIRST_SCREEN = 15;
const timeOf = (row?: Photo) => (row ? takenAt(row) : Infinity);

export interface Feed {
  method: string;
  params: Record<string, unknown>;
  rows: Photo[];
  nextStart: number;
  hasNext: boolean;
  searchPaused?: boolean;
  partial?: boolean;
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
  let provisional = new Set<string>();
  let confirmed = Infinity;
  let lastLoaded: string | undefined;
  let filling: Promise<void> | undefined;
  const own = method === "timeline" && !Object.keys(params).length;

  function pause() {
    paused = true;
    needsRefresh ||= refreshing || provisional.size > 0;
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
    const request = fetchMore(
      first ? FIRST_PAGE : limit ?? (own ? OWN_PAGE : undefined),
      generation
    ).finally(
      () => pending === request && (pending = null)
    );
    pending = request;
    const started = generation;
    if (first)
      void request.then(async () => {
        if (started !== generation) return;
        await loadMore();
        await filling;
        while (
          started === generation &&
          provisional.size &&
          feed.hasNext &&
          !feed.error
        )
          await loadMore(Math.max(provisional.size, PAGE_SIZE));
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
    const add = async (shown: Photo[], open = true) => {
      if (!shown.length || started !== generation) return;
      if (open) await hydrateSaved(shown, controller.signal);
      else hold(shown);
      if (started !== generation) return;
      const known = new Set(feed.rows.map((row) => row.name));
      const fresh = shown.filter(
        (row) => !known.has(row.name) && timeOf(row) < confirmed
      );
      fresh.forEach((row) => provisional.add(row.name));
      setRows(fresh, true);
      feed.loaded = true;
    };
    const head = await keptRows(false);
    await add(head.slice(0, FIRST_SCREEN));
    await add(head.slice(FIRST_SCREEN));
    filling = keptRows(true)
      .then((rows) => add(rows, false))
      .catch(() => {});
  }

  function confirm(page: { rows: Photo[]; has_next: boolean }) {
    const names = new Set(page.rows.map((row) => row.name));
    confirmed = page.has_next ? timeOf(page.rows.at(-1)) : -Infinity;
    const stale = new Set(
      [...provisional].filter((name) => names.has(name))
    );
    for (const row of feed.rows)
      if (provisional.has(row.name) && timeOf(row) >= confirmed)
        stale.add(row.name);
    stale.forEach((name) => provisional.delete(name));
    const kept = feed.rows.filter(
      (row) => !stale.has(row.name) && !names.has(row.name)
    );
    setRows(kept.concat(page.rows));
  }

  async function fetchMore(limit: number | undefined, started: number) {
    feed.loading = true;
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
        if (started !== generation || provisional.size) return;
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
        kept,
        own
      );
      if (started !== generation) return;
      if (!feed.nextStart) feed.total = page.total;
      if (provisional.size) confirm(page);
      else {
        confirmed = page.has_next ? timeOf(page.rows.at(-1)) : -Infinity;
        const known = new Set(feed.rows.map((row) => row.name));
        setRows(page.rows.filter((row) => !known.has(row.name)), true);
      }
      feed.nextStart = page.next_start;
      lastLoaded = page.rows.at(-1)?.name ?? lastLoaded;
      feed.hasNext = page.has_next;
      feed.searchPaused = page.search_paused;
      feed.partial = Boolean(page.rest);
      feed.error = null;
      page.rest?.then(
        (full) => {
          if (started !== generation) return;
          const names = new Set(full.rows.map((row) => row.name));
          const more = full.has_next || full.search_paused;
          setRows(
            more
              ? full.rows.concat(feed.rows.filter((row) => !names.has(row.name)))
              : full.rows
          );
          feed.total = full.total;
          feed.nextStart = full.next_start;
          feed.hasNext = full.has_next;
          feed.searchPaused = full.search_paused;
          feed.partial = false;
        },
        (error) => {
          if (started !== generation) return;
          feed.partial = false;
          feed.error = errorText(error);
        }
      );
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
    provisional = new Set();
    confirmed = Infinity;
    feed.rows = [];
    feed.nextStart = 0;
    feed.hasNext = true;
    feed.searchPaused = false;
    feed.partial = false;
    await loadMore();
  }

  async function mergeHead(page: { rows: Photo[] }, started: number) {
    const last = feed.rows.findIndex(
      (row) => row.name === page.rows.at(-1)?.name
    );
    const shift = page.rows.length - last - 1;
    if (last < 0 || !lastLoaded) return false;
    const probe = await fetchPage(
      feed.method,
      { ...feed.params, start: feed.nextStart + shift - 1, limit: 1 },
      controller.signal,
      undefined,
      undefined,
      own
    );
    if (started !== generation) return true;
    if (probe.rows[0]?.name !== lastLoaded) return false;
    const names = new Set(page.rows.map((row) => row.name));
    const tail = feed.rows.slice(last + 1);
    if (tail.some((row) => names.has(row.name))) return false;
    setRows(page.rows.concat(tail));
    feed.nextStart += shift;
    return true;
  }

  async function refresh(head = false): Promise<void> {
    if (paused) {
      needsRefresh = true;
      return;
    }
    if (!feed.loaded || feed.params.search) return reload();
    cancel();
    refreshing = true;
    const started = generation;
    const short = head && !provisional.size && feed.rows.length > PAGE_SIZE;
    try {
      const page = await fetchPage(
        feed.method,
        {
          ...feed.params,
          start: 0,
          limit: short ? PAGE_SIZE : Math.max(feed.rows.length, PAGE_SIZE),
        },
        controller.signal,
        undefined,
        undefined,
        own,
        true
      );
      if (started !== generation) return;
      if (short) {
        if (!(await mergeHead(page, started))) return refresh();
        feed.error = null;
        return;
      }
      setRows(page.rows);
      provisional = new Set();
      confirmed = page.has_next ? timeOf(page.rows.at(-1)) : -Infinity;
      feed.total = page.total;
      feed.nextStart = page.next_start;
      lastLoaded = page.rows.at(-1)?.name ?? lastLoaded;
      feed.hasNext = page.has_next;
      feed.searchPaused = page.search_paused;
      feed.partial = false;
      feed.error = null;
    } catch (error) {
      if (started !== generation || !feed.partial) return;
      feed.partial = false;
      feed.error = errorText(error);
    } finally {
      if (started === generation) {
        refreshing = false;
        feed.loading = false;
      }
    }
  }

  watch(lateRead, (read) => {
    const name = feed.method.includes(".")
      ? feed.method
      : "photos.api.photos." + feed.method;
    if (read?.method === name && feed.loaded && !feed.params.search)
      void refresh();
  });

  function retryMore() {
    feed.hasNext = true;
    return loadMore();
  }

  function sort() {
    const { rows } = feed;
    if (rows.some((row, at) => at && takenAt(row) > takenAt(rows[at - 1])))
      feed.rows = captureOrder(rows);
  }

  function remove(names: string[]) {
    const gone = new Set(names);
    names.forEach((name) => provisional.delete(name));
    feed.rows = feed.rows.filter((row) => !gone.has(row.name));
  }

  return { feed, loadMore, retryMore, reload, refresh, remove, sort, cancel, pause, resume };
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
