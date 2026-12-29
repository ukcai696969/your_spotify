import { logger } from "../logger";

/**
 * "high": login /me and currently-playing. "normal": the poller and
 * user-facing calls. "low": background enrichment — it must always
 * yield to polling, so it sits in its own queue behind both, with a
 * longer deadline (see deadlineMs) so yielding does not kill it.
 */
export type RequestPriority = "low" | "normal" | "high";

interface HttpClientRequestConfig {
  method: string;
  url: string;
  data?: any;
  params?: Record<string, string>;
  headers?: Record<string, string>;
  priority?: RequestPriority;
  retry429MaxAttempts?: number;
  /**
   * Per-request deadline override. Low-priority background work passes
   * a longer deadline so it can wait out poller bursts in the queue
   * instead of dying on the default deadline and being mistaken for a
   * rate limit by its caller.
   */
  deadlineMs?: number;
  /**
   * Reject without fetching if the shared 429 gate is active when this
   * request reaches execution, whatever its priority. For user-facing
   * writes that must fail fast instead of spending a call into an
   * active rate limit, without dropping to low priority (which would
   * queue them behind background enrichment). Low-priority requests
   * are always gate-checked, flag or not.
   */
  respectRateLimitGate?: boolean;
}

interface HttpClientResponse<T> {
  status: number;
  statusText: string;
  data: T;
}

interface QueueItem<T = any> {
  config: HttpClientRequestConfig;
  resolve: (value: HttpClientResponse<T>) => void;
  reject: (reason?: unknown) => void;
  retry429AttemptCount: number;
  /** True once resolved/rejected (incl. by the deadline); guards every path. */
  settled: boolean;
  /** Epoch ms by which this request must settle. */
  deadlineAt: number;
  deadlineTimer: ReturnType<typeof setTimeout> | null;
  requeueTimer: ReturnType<typeof setTimeout> | null;
  /** Controller for the in-flight attempt, so the deadline can abort it. */
  abortController: AbortController | null;
}

interface QueueState {
  highPriorityQueue: QueueItem<any>[];
  normalPriorityQueue: QueueItem<any>[];
  lowPriorityQueue: QueueItem<any>[];
  isProcessingQueue: boolean;
  /** Epoch ms until which Spotify has told us (via 429) to back off. */
  rateLimitedUntil: number;
}

export class HttpError extends Error {
  public readonly status: number;
  public readonly statusText: string;
  public readonly body: string;
  /** Raw Retry-After from a 429, uncapped, when the server sent one. */
  public readonly retryAfterMs?: number;

  constructor(options: {
    status: number;
    statusText: string;
    body: string;
    retryAfterMs?: number;
  }) {
    super(
      `HTTP error! status: ${options.status}, statusText: ${options.statusText}, body: ${options.body}`,
    );
    this.status = options.status;
    this.statusText = options.statusText;
    this.body = options.body;
    this.retryAfterMs = options.retryAfterMs;
  }
}

/**
 * The request did not settle within its deadline (queued, waiting out a
 * 429 requeue delay, or in flight). Deliberately not an HttpError: no HTTP
 * response was received, and callers must not treat it as retryable inline.
 */
export class QueueDeadlineError extends Error {
  /**
   * True when the deadline fired while an attempt was in flight (the
   * fetch was aborted, so the server may already have acted — e.g. a
   * playlist create POST may have succeeded with its response lost).
   * False when it fired while queued / waiting out a 429 requeue, in
   * which case the request definitely never reached Spotify.
   */
  public readonly mayHaveExecuted: boolean;

  constructor(message: string, mayHaveExecuted = false) {
    super(message);
    this.name = "QueueDeadlineError";
    this.mayHaveExecuted = mayHaveExecuted;
  }
}

/**
 * A gate-aware request (low-priority background enrichment, or any
 * request with respectRateLimitGate) reached execution while the
 * shared 429 rate-limit gate was active, so it was rejected WITHOUT
 * fetching. The gate is re-checked at execution time, not just at
 * enqueue: a request queued before a 429 tripped the gate must not
 * spend a Spotify call into the limit when its turn comes. Poller /
 * login traffic (normal/high, no flag) is never gate-rejected here.
 */
export class RateLimitGateError extends Error {
  /** Epoch ms until which the gate is active. */
  public readonly gateUntil: number;

  constructor(gateUntil: number) {
    super(
      `Spotify rate-limit gate active until ${new Date(gateUntil).toISOString()}; gate-aware request not sent`,
    );
    this.name = "RateLimitGateError";
    this.gateUntil = gateUntil;
  }
}

const DEFAULT_RETRY_429_MAX_ATTEMPTS = 5;
const DEFAULT_RETRY_AFTER_MS = 1000;
// Spotify app-level rate limits can send Retry-After of minutes to hours.
// Never sleep that long, and never sleep while holding the serial queue:
// that silently froze the poller with no log line. A raw Retry-After above
// this cap is not waited out at all: the 429 is thrown to the caller at
// once (with the uncapped value on HttpError.retryAfterMs) and the
// rate-limit gate below tells the poller to pause.
const MAX_RETRY_AFTER_MS = 30_000;
// How far a single 429 may push the rate-limit gate. The raw Retry-After
// can be hours; the gate is capped so polling resumes and re-checks (and
// re-trips the gate if Spotify is still limiting) instead of going dark
// for the full raw duration on one response.
const MAX_RATE_LIMIT_GATE_MS = 30 * 60 * 1000;
// Overall deadline from enqueue, so a request can never wait forever
// behind a wedged queue; callers log/retry instead of hanging silently.
const REQUEST_DEADLINE_MS = 60_000;
// A 429 retry is only worth requeueing if it can plausibly finish before
// the deadline, with this much headroom for the attempt itself.
const RETRY_DEADLINE_HEADROOM_MS = 5_000;
// Per-attempt fetch cap: no fetch may hang forever, this queue is serial,
// so one stuck request blocks everything behind it.
const FETCH_TIMEOUT_MS = 15_000;

function createQueueState(): QueueState {
  return {
    highPriorityQueue: [],
    normalPriorityQueue: [],
    lowPriorityQueue: [],
    isProcessingQueue: false,
    rateLimitedUntil: 0,
  };
}

export class QueuedHttpClientFactory {
  private readonly queueState: QueueState = createQueueState();

  constructor(
    private readonly options: {
      baseURL: string;
      headers: Record<string, string>;
    },
  ) {}

  createClient(headers: Record<string, string>) {
    const mergedHeaders = { ...this.options.headers, ...headers };
    return new QueuedHttpClient(
      this.options.baseURL,
      mergedHeaders,
      this.queueState,
    );
  }

  /** Epoch ms until which a 429 says to back off; 0/past = no gate. */
  rateLimitedUntil(): number {
    return this.queueState.rateLimitedUntil;
  }
}

export class QueuedHttpClient {
  constructor(
    private readonly baseURL: string,
    private readonly headers: Record<string, string>,
    private readonly queueState: QueueState = createQueueState(),
  ) {}

  request<T = any>(
    config: HttpClientRequestConfig,
  ): Promise<HttpClientResponse<T>> {
    return new Promise<HttpClientResponse<T>>((resolve, reject) => {
      const queueItem: QueueItem<T> = {
        config: {
          ...config,
          headers: { ...this.headers, ...config.headers },
          url: config.url.startsWith("http")
            ? config.url
            : this.baseURL + config.url,
        },
        resolve,
        reject,
        retry429AttemptCount: 0,
        settled: false,
        deadlineAt: Date.now() + (config.deadlineMs ?? REQUEST_DEADLINE_MS),
        deadlineTimer: null,
        requeueTimer: null,
        abortController: null,
      };

      // Settle guards: the first settle wins, later ones (a late fetch
      // result, processQueue's catch after a deadline abort, ...) are
      // no-ops, and both timers are always cleared so nothing fires
      // against an already-settled item.
      const clearTimers = () => {
        if (queueItem.deadlineTimer) {
          clearTimeout(queueItem.deadlineTimer);
          queueItem.deadlineTimer = null;
        }
        if (queueItem.requeueTimer) {
          clearTimeout(queueItem.requeueTimer);
          queueItem.requeueTimer = null;
        }
      };
      queueItem.resolve = ((value: HttpClientResponse<T>) => {
        if (queueItem.settled) {
          return;
        }
        queueItem.settled = true;
        clearTimers();
        resolve(value);
      }) as typeof queueItem.resolve;
      queueItem.reject = ((reason?: unknown) => {
        if (queueItem.settled) {
          return;
        }
        queueItem.settled = true;
        clearTimers();
        reject(reason);
      }) as typeof queueItem.reject;

      queueItem.deadlineTimer = setTimeout(() => {
        if (queueItem.settled) {
          return;
        }
        // Pull it out of whichever queue it is waiting in, cancel any
        // pending 429 requeue, and abort the attempt if one is in flight,
        // so a dead request never executes (or keeps executing) later.
        for (const queue of [
          this.queueState.highPriorityQueue,
          this.queueState.normalPriorityQueue,
          this.queueState.lowPriorityQueue,
        ]) {
          const index = queue.indexOf(queueItem as QueueItem<any>);
          if (index !== -1) {
            queue.splice(index, 1);
          }
        }
        if (queueItem.requeueTimer) {
          clearTimeout(queueItem.requeueTimer);
          queueItem.requeueTimer = null;
        }
        const mayHaveExecuted = queueItem.abortController !== null;
        queueItem.abortController?.abort();
        const deadlineMs = config.deadlineMs ?? REQUEST_DEADLINE_MS;
        logger.warn(
          `[spotify-queue] request deadline exceeded after ${deadlineMs}ms: ${config.method} ${config.url}`,
        );
        queueItem.reject(
          new QueueDeadlineError(
            `Spotify request timed out after ${deadlineMs}ms in queue: ${config.method} ${config.url}`,
            mayHaveExecuted,
          ),
        );
      }, config.deadlineMs ?? REQUEST_DEADLINE_MS);

      this.enqueue(queueItem);

      this.processQueue();
    });
  }

  get<T = any>(url: string, config?: Partial<HttpClientRequestConfig>) {
    return this.request<T>({ ...config, method: "get", url });
  }

  delete<T = any>(url: string, config?: Partial<HttpClientRequestConfig>) {
    return this.request<T>({ ...config, method: "delete", url });
  }

  head<T = any>(url: string, config?: Partial<HttpClientRequestConfig>) {
    return this.request<T>({ ...config, method: "head", url });
  }

  options<T = any>(url: string, config?: Partial<HttpClientRequestConfig>) {
    return this.request<T>({ ...config, method: "options", url });
  }

  post<T = any>(url: string, config?: Partial<HttpClientRequestConfig>) {
    return this.request<T>({ ...config, method: "post", url });
  }

  put<T = any>(url: string, config?: Partial<HttpClientRequestConfig>) {
    return this.request<T>({ ...config, method: "put", url });
  }

  patch<T = any>(url: string, config?: Partial<HttpClientRequestConfig>) {
    return this.request<T>({ ...config, method: "patch", url });
  }

  private processQueue() {
    if (this.queueState.isProcessingQueue) {
      return;
    }

    const next = this.dequeueNext();
    if (!next) {
      return;
    }

    this.queueState.isProcessingQueue = true;

    this.execute(next)
      .catch((error) => {
        next.reject(error);
      })
      .finally(() => {
        this.queueState.isProcessingQueue = false;
        this.processQueue();
      });
  }

  private async execute<T = any>(queueItem: QueueItem<T>) {
    if (queueItem.settled) {
      return;
    }

    // Gate re-check at execution (blocker: enqueue-time checks go
    // stale while a request waits in the queue; a 429 in the meantime
    // must stop a gate-aware request fetching). Poller/login traffic
    // (normal/high without the flag) is unaffected.
    if (
      (queueItem.config.priority === "low" ||
        queueItem.config.respectRateLimitGate) &&
      this.queueState.rateLimitedUntil > Date.now()
    ) {
      queueItem.reject(
        new RateLimitGateError(this.queueState.rateLimitedUntil),
      );
      return;
    }

    const url = new URL(queueItem.config.url);

    if (queueItem.config.params) {
      Object.entries(queueItem.config.params).forEach(([key, value]) => {
        url.searchParams.append(key, value);
      });
    }

    // Per-attempt controller, composed manually with the fetch cap: the
    // timer aborts it after FETCH_TIMEOUT_MS, and the request deadline
    // aborts the same controller (via queueItem.abortController) if it
    // fires first. No AbortSignal.any/timeout: one controller, two
    // possible aborters.
    const abortController = new AbortController();
    queueItem.abortController = abortController;
    const fetchTimer = setTimeout(() => {
      abortController.abort();
    }, FETCH_TIMEOUT_MS);

    try {
      const payload: RequestInit = {
        method: queueItem.config.method,
        headers: queueItem.config.headers,
        body: queueItem.config.data
          ? JSON.stringify(queueItem.config.data)
          : undefined,
        credentials: "include",
        signal: abortController.signal,
      };

      const response = await fetch(url, payload);

      if (queueItem.settled) {
        return;
      }

      if (!response.ok) {
        const text = await response.text();

        if (response.status !== 429) {
          throw new HttpError({
            status: response.status,
            statusText: response.statusText,
            body: text,
          });
        }

        if (queueItem.settled) {
          return;
        }

        const maxAttempts =
          queueItem.config.retry429MaxAttempts ??
          DEFAULT_RETRY_429_MAX_ATTEMPTS;
        // Uncapped: callers and the gate need Spotify's real number, not
        // a locally shortened one.
        const rawRetryAfterMs = this.parseRetryAfterHeader(response);
        const now = Date.now();
        // Every 429 trips the gate (capped at 30min, never shortened by a
        // later smaller 429) so the poller pauses instead of hammering.
        this.queueState.rateLimitedUntil = Math.max(
          this.queueState.rateLimitedUntil,
          now + Math.min(rawRetryAfterMs, MAX_RATE_LIMIT_GATE_MS),
        );
        const gateUntil = new Date(
          this.queueState.rateLimitedUntil,
        ).toISOString();

        const attemptsExhausted = queueItem.retry429AttemptCount >= maxAttempts;
        const retryAfterTooLong = rawRetryAfterMs > MAX_RETRY_AFTER_MS;
        const retryMissesDeadline =
          now + rawRetryAfterMs + RETRY_DEADLINE_HEADROOM_MS >
          queueItem.deadlineAt;

        if (attemptsExhausted || retryAfterTooLong || retryMissesDeadline) {
          logger.warn(
            `[spotify-queue] 429 rate limited on ${queueItem.config.method} ${queueItem.config.url}; raw Retry-After ${rawRetryAfterMs}ms, rate-limit gate until ${gateUntil}; not requeueing (attempts ${queueItem.retry429AttemptCount}/${maxAttempts}${retryAfterTooLong ? `, Retry-After over ${MAX_RETRY_AFTER_MS}ms cap` : ""}${retryMissesDeadline ? ", retry would miss request deadline" : ""}), throwing to caller`,
          );
          throw new HttpError({
            status: response.status,
            statusText: response.statusText,
            body: text,
            retryAfterMs: rawRetryAfterMs,
          });
        }

        queueItem.retry429AttemptCount += 1;
        logger.warn(
          `[spotify-queue] 429 rate limited on ${queueItem.config.method} ${queueItem.config.url}; raw Retry-After ${rawRetryAfterMs}ms, rate-limit gate until ${gateUntil}; retry ${queueItem.retry429AttemptCount}/${maxAttempts} in ${rawRetryAfterMs}ms (queue released meanwhile)`,
        );
        // Do not sleep inside execute(): isProcessingQueue stays true for
        // the whole sleep, freezing every other request. Release the
        // queue and requeue after the delay instead. The item
        // resolves/rejects when retried; do not settle it here. The
        // handle is stored so settling (incl. the deadline) cancels it.
        queueItem.requeueTimer = setTimeout(() => {
          queueItem.requeueTimer = null;
          if (queueItem.settled) {
            return;
          }
          this.requeue(queueItem);
          this.processQueue();
        }, rawRetryAfterMs);
        return;
      }

      // 204 No Content (e.g. Spotify currently-playing with nothing playing,
      // or playback commands) has no JSON body to parse.
      const text = await response.text();
      const data = text ? JSON.parse(text) : undefined;
      queueItem.resolve({
        data,
        status: response.status,
        statusText: response.statusText,
      });
    } finally {
      clearTimeout(fetchTimer);
      if (queueItem.abortController === abortController) {
        queueItem.abortController = null;
      }
    }
  }

  private queueFor(priority: RequestPriority | undefined) {
    if (priority === "high") {
      return this.queueState.highPriorityQueue;
    }
    if (priority === "low") {
      return this.queueState.lowPriorityQueue;
    }
    return this.queueState.normalPriorityQueue;
  }

  private requeue(queueItem: QueueItem<any>) {
    this.queueFor(queueItem.config.priority).unshift(queueItem);
  }

  private enqueue(queueItem: QueueItem<any>) {
    this.queueFor(queueItem.config.priority).push(queueItem);
  }

  private dequeueNext() {
    // Skip (and drop) items that already settled while queued, e.g. via
    // the deadline; they must never execute.
    for (;;) {
      const next =
        this.queueState.highPriorityQueue.shift() ??
        this.queueState.normalPriorityQueue.shift() ??
        this.queueState.lowPriorityQueue.shift();
      if (!next || !next.settled) {
        return next;
      }
    }
  }

  private parseRetryAfterHeader(response: Response) {
    const retryAfter = response.headers.get("retry-after");
    if (!retryAfter) {
      return DEFAULT_RETRY_AFTER_MS;
    }

    const retryAfterValue = Array.isArray(retryAfter)
      ? retryAfter[0]
      : retryAfter;

    const retryAfterAsNumber = Number(retryAfterValue);
    if (!Number.isNaN(retryAfterAsNumber)) {
      return Math.max(0, retryAfterAsNumber * 1000);
    }

    const retryAtTimestamp = Date.parse(retryAfterValue);
    if (Number.isNaN(retryAtTimestamp)) {
      return DEFAULT_RETRY_AFTER_MS;
    }

    return Math.max(0, retryAtTimestamp - Date.now());
  }

  private sleep(ms: number) {
    return new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });
  }
}
