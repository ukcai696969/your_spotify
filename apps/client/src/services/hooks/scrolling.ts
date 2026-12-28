import { useState, useRef, useEffect } from "react";

import { DEFAULT_ITEMS_TO_LOAD } from "../apis/api";
import { Interval } from "../intervals";

// react-infinite-scroll-component v7 watches a sentinel with an
// IntersectionObserver whose rootMargin is (1 - scrollThreshold) of the
// viewport, and it only fires on intersection *transitions*. If a page ends up
// short enough that the sentinel stays inside that band, it never leaves the
// intersection and no further page is ever requested (upstream #595, PR #603).
// Keep loading until the sentinel is provably outside the band so the
// observer gets its transition.
const SENTINEL_BAND = 0.2; // = 1 - InfiniteScroll's default scrollThreshold

// A failed fetch must not wedge the list: InfiniteScroll only re-fires on
// sentinel intersection transitions (and only resets when dataLength
// changes), so with hasMore still true its loader would spin forever after a
// transient error. Retry the same page with capped exponential backoff, then
// give up (hasMore=false stops the loader) until the interval changes.
const MAX_RETRY_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 1000;

function isSentinelClear() {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return true;
  }
  const doc = document.documentElement;
  const below = doc.scrollHeight - doc.scrollTop - window.innerHeight;
  return below > window.innerHeight * SENTINEL_BAND;
}

export function useInfiniteScroll<T>(
  interval: Interval,
  call: (
    start: Date,
    end: Date,
    nb: number,
    offset: number,
  ) => Promise<{ data: T[] }>,
  filter?: (item: T) => boolean,
) {
  const [items, setItems] = useState<T[]>([]);
  const [hasMore, setHasMore] = useState(true);
  const [autoFillCycle, setAutoFillCycle] = useState(0);

  const ref = useRef<(force?: boolean) => Promise<void>>(async () => {});
  const isFetchingRef = useRef(false);
  const generationRef = useRef(0);
  const fetchedCountRef = useRef(0);
  const retryAttemptsRef = useRef(0);
  const retryTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearRetryTimeout = () => {
    if (retryTimeoutRef.current !== null) {
      clearTimeout(retryTimeoutRef.current);
      retryTimeoutRef.current = null;
    }
  };

  ref.current = async (isNew = false) => {
    if (!hasMore && !isNew) return;
    // In-flight guard: the sentinel and the auto-fill effect below can both
    // ask for the next page; only one request may run at a time.
    if (isFetchingRef.current) return;

    // This fetch supersedes any scheduled retry (including when the retry
    // timer itself is what invoked us), so the timer cannot later fire an
    // extra, unrequested page load.
    clearRetryTimeout();

    const generation = generationRef.current;
    isFetchingRef.current = true;
    try {
      const result = await call(
        interval.start,
        interval.end,
        DEFAULT_ITEMS_TO_LOAD,
        // Offset by rows fetched, not rows kept, so a filter dropping rows
        // cannot make the next page re-fetch (and duplicate) the same rows.
        isNew ? 0 : fetchedCountRef.current,
      );

      // Ignore late responses from a previous interval generation
      if (generation !== generationRef.current) return;

      const filteredData = filter ? result.data.filter(filter) : result.data;

      fetchedCountRef.current = isNew
        ? result.data.length
        : fetchedCountRef.current + result.data.length;

      setItems((prevItems) => {
        if (isNew) return filteredData;
        return [...prevItems, ...filteredData];
      });

      retryAttemptsRef.current = 0;

      const nextHasMore = result.data.length === DEFAULT_ITEMS_TO_LOAD;
      setHasMore(nextHasMore);
      setAutoFillCycle((prev) => prev + 1);
    } catch (e) {
      console.error(e);

      // A failure from a previous interval generation must not schedule a
      // retry or stop loading for the current one.
      if (generation !== generationRef.current) return;

      // No autoFillCycle bump on error: auto-fill must not retry in a loop.
      // Instead retry this same page (same isNew, and fetchedCountRef is
      // untouched on error so the offset is unchanged) after a backoff.
      // hasMore stays true during the wait so the loader remains, but the
      // retry is timer-driven rather than relying on a sentinel transition
      // that may never come.
      if (retryAttemptsRef.current < MAX_RETRY_ATTEMPTS) {
        retryAttemptsRef.current += 1;
        const delay = RETRY_BASE_DELAY_MS * 2 ** (retryAttemptsRef.current - 1);
        clearRetryTimeout();
        retryTimeoutRef.current = setTimeout(() => {
          retryTimeoutRef.current = null;
          if (generation !== generationRef.current) return;
          void ref.current(isNew);
        }, delay);
      } else {
        // Retries exhausted: stop the loader instead of spinning forever.
        // Changing the interval resets hasMore and the retry count.
        setHasMore(false);
      }
    } finally {
      if (generation === generationRef.current) {
        isFetchingRef.current = false;
      }
    }
  };

  const onNext = (force = false) => {
    void ref.current(force);
  };

  useEffect(() => {
    generationRef.current += 1;
    isFetchingRef.current = false;
    fetchedCountRef.current = 0;
    retryAttemptsRef.current = 0;
    clearRetryTimeout();

    setHasMore(true);
    setItems([]);
    setAutoFillCycle(0);
    // Defer the first load until after reset state is committed
    const timeout = setTimeout(() => {
      void ref.current(true);
    }, 0);

    // Runs on interval change and on unmount: no retry (or first load) may
    // fire for a stale interval or after the component is gone.
    return () => {
      clearTimeout(timeout);
      clearRetryTimeout();
    };
    // clearRetryTimeout only touches a ref, so it need not be a dependency.
  }, [interval]);

  useEffect(() => {
    // autoFillCycle only advances after a successful fetch, and hasMore goes
    // false on a short/empty page, so this cannot loop once data runs out.
    if (autoFillCycle === 0 || !hasMore) return;
    if (isFetchingRef.current) return;
    if (isSentinelClear()) return;

    // Trigger sequential page loads until the viewport becomes scrollable
    const timeout = setTimeout(() => {
      void ref.current();
    }, 0);

    return () => clearTimeout(timeout);
  }, [autoFillCycle, hasMore]);

  return { items, hasMore, onNext };
}
