import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { EmbeddingModelCard } from "../embedding-model-cards.ts";
import { EmbeddingAdmission, type Heads, type Outcome, type Permit } from "./admission-control.ts";
import type { BackgroundLingerInput, EmbeddingAttempt, EmbeddingAttemptObserver } from "./types.ts";

const RETRY_DELAYS_MS = [150, 500];
const DEFAULT_ADMISSION_HARD_CAP = 24;
const transports = new Map<string, EmbeddingHttpTransport>();

export function embeddingHttpTransport(
  url: string,
  key: string | undefined,
  concurrency: number,
  modelCard?: EmbeddingModelCard,
) {
  // Unify quota domain per (origin, apiKey) regardless of caller chunkConcurrency.
  const identity = createHash("sha256")
    .update(JSON.stringify([new URL(url).origin, key ?? ""]))
    .digest("hex");
  let transport = transports.get(identity);
  if (!transport) {
    transport = new EmbeddingHttpTransport(concurrency, modelCard);
    transports.set(identity, transport);
  } else {
    transport.configure(concurrency, modelCard);
  }
  return transport;
}

export interface EmbeddingRateLimit {
  readonly rpmLimit?: number;
  readonly tpmLimit?: number;
  readonly estimatedTokens?: number;
}

export const RATE_LIMIT_SAFETY_FACTOR = 0.85;

function hasRateLimit(rateLimit: EmbeddingRateLimit | undefined): rateLimit is EmbeddingRateLimit {
  if (!rateLimit) return false;
  return Boolean(
    (rateLimit.rpmLimit && rateLimit.rpmLimit > 0) ||
    (rateLimit.tpmLimit && rateLimit.tpmLimit > 0),
  );
}

function bucketWaitMs(remaining: number, cost: number, capacity: number): number {
  if (capacity <= 0 || remaining >= cost) return 0;
  return ((cost - remaining) / capacity) * 60_000;
}

/** Lightweight RPM + TPM token-bucket pacer with safety margin. */
export class EmbeddingRateLimiter {
  private requestTokens = 0;
  private tokenTokens = 0;
  private lastRefillMs: number | undefined;
  private rpmCapacity = 0;
  private tpmCapacity = 0;

  private refill(rateLimit: EmbeddingRateLimit, nowMs: number): void {
    const effectiveRpm =
      rateLimit.rpmLimit && rateLimit.rpmLimit > 0
        ? rateLimit.rpmLimit * RATE_LIMIT_SAFETY_FACTOR
        : 0;
    const effectiveTpm =
      rateLimit.tpmLimit && rateLimit.tpmLimit > 0
        ? rateLimit.tpmLimit * RATE_LIMIT_SAFETY_FACTOR
        : 0;
    if (this.lastRefillMs === undefined) {
      this.rpmCapacity = effectiveRpm;
      this.tpmCapacity = effectiveTpm;
      this.requestTokens = effectiveRpm;
      this.tokenTokens = effectiveTpm;
      this.lastRefillMs = nowMs;
      return;
    }
    const elapsedMin = Math.max(0, nowMs - this.lastRefillMs) / 60_000;
    this.lastRefillMs = nowMs;
    this.rpmCapacity = effectiveRpm;
    this.tpmCapacity = effectiveTpm;
    if (effectiveRpm > 0) {
      this.requestTokens = Math.min(effectiveRpm, this.requestTokens + elapsedMin * effectiveRpm);
    }
    if (effectiveTpm > 0) {
      this.tokenTokens = Math.min(effectiveTpm, this.tokenTokens + elapsedMin * effectiveTpm);
    }
  }

  /** Returns wait time in ms before dispatching; reserves quota immediately when 0. */
  reserve(rateLimit: EmbeddingRateLimit | undefined, nowMs = Date.now()): number {
    if (!hasRateLimit(rateLimit)) return 0;
    this.refill(rateLimit, nowMs);
    const tokenCost = Math.min(
      this.tpmCapacity || Infinity,
      Math.max(1, rateLimit.estimatedTokens ?? 1),
    );
    const rpmWait = bucketWaitMs(this.requestTokens, 1, this.rpmCapacity);
    const tpmWait = bucketWaitMs(this.tokenTokens, tokenCost, this.tpmCapacity);
    const waitMs = Math.ceil(Math.max(rpmWait, tpmWait));
    if (waitMs > 0) return waitMs;
    if (this.rpmCapacity > 0) this.requestTokens -= 1;
    if (this.tpmCapacity > 0) this.tokenTokens -= tokenCost;
    return 0;
  }
}

type RequestOptions = {
  timeoutMs: number;
  signal?: AbortSignal;
  background: boolean;
  retry?: boolean;
  rateLimit?: EmbeddingRateLimit;
  observation?: { model: string; observe: EmbeddingAttemptObserver };
};

type Waiter = {
  tokens: number;
  start: (permit?: Permit) => void;
};

export class EmbeddingHttpError extends Error {
  readonly status: number;
  readonly detail: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;

  constructor(status: number, detail: string, retryable = true, retryAfterMs?: number) {
    super(`embedding server returned ${status}: ${detail}`);
    this.status = status;
    this.detail = detail;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

function canEnableAdmission(card: EmbeddingModelCard | undefined): card is EmbeddingModelCard {
  if (!card || card.maxBatchSize < 1) return false;
  if (!card.rpmLimit && !card.tpmLimit) return false;
  const rpmOk = card.rpmLimit === undefined || card.rpmLimit * RATE_LIMIT_SAFETY_FACTOR >= 1;
  const tpmOk = card.tpmLimit === undefined || card.tpmLimit * RATE_LIMIT_SAFETY_FACTOR >= 1;
  return rpmOk && tpmOk;
}

function classifyAdmissionOutcome(
  error: unknown,
  callerSignal?: AbortSignal,
  timeoutSignal?: AbortSignal,
): { status: Outcome; retryAfterMs?: number } {
  if (error instanceof EmbeddingHttpError) {
    return { status: error.status, retryAfterMs: error.retryAfterMs };
  }
  if (callerSignal?.aborted) return { status: "cancel" };
  if (timeoutSignal?.aborted) return { status: "timeout" };
  return { status: "network" };
}

/** Shares provider capacity and throttling across clients with the same (origin, apiKey). */
class EmbeddingHttpTransport {
  private concurrency: number;
  private active = 0;
  private background = 0;
  private throttleUntil = 0;
  private readonly rateLimiter = new EmbeddingRateLimiter();
  private admission?: EmbeddingAdmission;
  private admissionCardKey?: string;
  private maxSingleTokens = Infinity;
  private dispatchTimer?: ReturnType<typeof setTimeout>;
  private readonly queries = new Set<Waiter>();
  private readonly documents = new Set<Waiter>();

  constructor(concurrency: number, modelCard?: EmbeddingModelCard) {
    this.concurrency = concurrency;
    this.configure(concurrency, modelCard);
  }

  configure(concurrency: number, modelCard?: EmbeddingModelCard): void {
    if (concurrency > this.concurrency) this.concurrency = concurrency;
    if (!canEnableAdmission(modelCard)) return;
    const key = `${modelCard.id}:${modelCard.rpmLimit ?? ""}:${modelCard.tpmLimit ?? ""}:${modelCard.maxBatchSize}`;
    if (this.admission && this.admissionCardKey === key) return;
    if (this.admission) return;
    this.admissionCardKey = key;
    this.maxSingleTokens = modelCard.tpmLimit
      ? Math.max(1, Math.floor(modelCard.tpmLimit * RATE_LIMIT_SAFETY_FACTOR))
      : Infinity;
    this.admission = new EmbeddingAdmission(
      modelCard,
      Math.max(this.concurrency, DEFAULT_ADMISSION_HARD_CAP),
      { limiter: this.rateLimiter },
    );
  }

  lingerMs(input: BackgroundLingerInput): number {
    return this.admission ? this.admission.lingerMs(Date.now(), input) : 0;
  }

  private clampTokens(raw?: number): number {
    const value = raw !== undefined && Number.isFinite(raw) ? Math.round(raw) : 1;
    return Math.min(this.maxSingleTokens, Math.max(1, value));
  }

  async json<T>(url: string, init: RequestInit, options: RequestOptions): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.request<T>(url, init, options, RETRY_DELAYS_MS[attempt] ?? 500);
      } catch (error) {
        const delay = RETRY_DELAYS_MS[attempt];
        if (
          delay === undefined ||
          options.retry === false ||
          options.signal?.aborted ||
          !retryable(error)
        )
          throw error;
        // A 429 already put the whole transport on hold.
        if (!(error instanceof EmbeddingHttpError && error.status === 429))
          await sleep(delay, undefined, { signal: options.signal });
      }
    }
  }

  private async request<T>(
    url: string,
    init: RequestInit,
    options: RequestOptions,
    retryDelay: number,
  ): Promise<T> {
    const timeout = AbortSignal.timeout(options.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const tokens = this.clampTokens(options.rateLimit?.estimatedTokens);
    for (;;) {
      const { release, permit } = await this.acquire(options.background, signal, tokens);
      let backoff: number;
      try {
        signal.throwIfAborted();
        if (permit) {
          return await this.executeWithPermit<T>(
            url,
            init,
            options,
            signal,
            timeout,
            retryDelay,
            permit,
          );
        }
        const rateWait = this.rateLimiter.reserve(options.rateLimit);
        backoff = Math.max(this.throttleUntil - Date.now(), rateWait);
        if (backoff <= 0) {
          const run = () => abortable(this.fetchJson<T>(url, init, signal, retryDelay), signal);
          return await (options.observation
            ? observeAttempt(run, options.observation, options.signal)
            : run());
        }
        if (backoff >= options.timeoutMs)
          throw new EmbeddingHttpError(
            429,
            "provider Retry-After exceeds the request timeout",
            false,
          );
      } finally {
        release();
      }
      await sleep(backoff, undefined, { signal });
    }
  }

  private async executeWithPermit<T>(
    url: string,
    init: RequestInit,
    options: RequestOptions,
    signal: AbortSignal,
    timeout: AbortSignal,
    retryDelay: number,
    permit: Permit,
  ): Promise<T> {
    const run = () => abortable(this.fetchJson<T>(url, init, signal, retryDelay), signal);
    let finished = false;
    try {
      const result = await (options.observation
        ? observeAttempt(run, options.observation, options.signal)
        : run());
      finished = true;
      permit.finish(Date.now(), 200);
      return result;
    } catch (error) {
      if (!finished) {
        const outcome = classifyAdmissionOutcome(error, options.signal, timeout);
        permit.finish(Date.now(), outcome.status, outcome.retryAfterMs);
      }
      throw error;
    }
  }

  private async fetchJson<T>(
    url: string,
    init: RequestInit,
    signal: AbortSignal,
    retryDelay: number,
  ): Promise<T> {
    const response = await fetch(url, { ...init, signal });
    if (response.ok) return (await response.json()) as T;
    let parsedRetryAfter: number | undefined;
    if (response.status === 429) {
      parsedRetryAfter = retryAfterMs(response.headers.get("retry-after"));
      const delay = parsedRetryAfter ?? retryDelay;
      this.throttleUntil = Math.max(this.throttleUntil, Date.now() + delay);
    }
    const detail = await response.text();
    throw new EmbeddingHttpError(response.status, detail, true, parsedRetryAfter);
  }

  private acquire(
    background: boolean,
    signal: AbortSignal,
    tokens: number,
  ): Promise<{ release: () => void; permit?: Permit }> {
    signal.throwIfAborted();
    const queue = background ? this.documents : this.queries;
    return new Promise((resolve, reject) => {
      const abort = () => {
        queue.delete(waiter);
        reject(signal.reason);
        this.dispatch();
      };
      const waiter: Waiter = {
        tokens,
        start: (permit) => {
          signal.removeEventListener("abort", abort);
          this.active++;
          if (background) this.background++;
          resolve({
            permit,
            release: () => {
              this.active--;
              if (background) this.background--;
              this.dispatch();
            },
          });
        },
      };
      queue.add(waiter);
      signal.addEventListener("abort", abort, { once: true });
      this.dispatch();
    });
  }

  private clearDispatchTimer(): void {
    if (this.dispatchTimer !== undefined) {
      clearTimeout(this.dispatchTimer);
      this.dispatchTimer = undefined;
    }
  }

  private scheduleDispatch(waitMs: number): void {
    this.clearDispatchTimer();
    this.dispatchTimer = setTimeout(
      () => {
        this.dispatchTimer = undefined;
        this.dispatch();
      },
      Math.max(1, Math.ceil(waitMs)),
    );
    this.dispatchTimer.unref?.();
  }

  private dispatchWithAdmission(admission: EmbeddingAdmission): void {
    this.clearDispatchTimer();
    for (;;) {
      const firstQuery = this.queries.values().next().value;
      const firstDoc = this.documents.values().next().value;
      const heads: Heads = {};
      if (firstQuery) heads.query = firstQuery.tokens;
      if (firstDoc) heads.background = firstDoc.tokens;
      if (heads.query === undefined && heads.background === undefined) return;
      const decision = admission.tryStart(Date.now(), heads);
      if ("waitMs" in decision) {
        if (Number.isFinite(decision.waitMs) && decision.waitMs > 0) {
          this.scheduleDispatch(decision.waitMs);
        }
        return;
      }
      const queue = decision.lane === "query" ? this.queries : this.documents;
      const next = queue.values().next().value;
      if (!next) {
        decision.finish(Date.now(), "cancel");
        return;
      }
      queue.delete(next);
      next.start(decision);
    }
  }

  private dispatch(): void {
    if (this.admission) {
      this.dispatchWithAdmission(this.admission);
      return;
    }
    while (this.active < this.concurrency) {
      if (this.startFirst(this.queries)) continue;
      // Reserve one lane for recall when the provider allows concurrent requests.
      if (this.background >= Math.max(1, this.concurrency - 1)) return;
      if (!this.startFirst(this.documents)) return;
    }
  }

  private startFirst(queue: Set<Waiter>): boolean {
    const next = queue.values().next().value;
    if (!next) return false;
    queue.delete(next);
    next.start();
    return true;
  }
}

async function observeAttempt<T>(
  run: () => Promise<T>,
  { model, observe }: NonNullable<RequestOptions["observation"]>,
  signal?: AbortSignal,
): Promise<T> {
  const started = performance.now();
  let outcome: EmbeddingAttempt["outcome"] = "success";
  try {
    return await run();
  } catch (error) {
    outcome = signal?.aborted ? "cancelled" : "failure";
    throw error;
  } finally {
    try {
      observe({
        model,
        durationMs: performance.now() - started,
        outcome,
      });
    } catch {
      // Reporting cannot delay retries or change the provider result.
    }
  }
}

function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function retryable(error: unknown): boolean {
  if (error instanceof EmbeddingHttpError)
    return error.retryable && (error.status === 429 || error.status >= 500);
  return error instanceof TypeError;
}

function retryAfterMs(header: string | null): number | undefined {
  if (!header?.trim()) return undefined;
  if (/^\d+$/u.test(header)) {
    const seconds = Number(header);
    return Number.isFinite(seconds) ? seconds * 1000 : undefined;
  }
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}
