const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
// Keep even a full RPM bucket exactly representable in integer credit units.
const MAX_RATE = Math.floor(Number.MAX_SAFE_INTEGER / MINUTE_MS);
const limits = {
  tenantRpm: MAX_RATE,
  tenantRps: MAX_RATE,
  tenantBurst: MAX_RATE,
  userRpm: MAX_RATE,
  userRps: MAX_RATE,
  userBurst: MAX_RATE,
  embeddingTokensPerWindow: Number.MAX_SAFE_INTEGER,
  embeddingWindowMs: DAY_MS,
  embeddingTokensPerDay: Number.MAX_SAFE_INTEGER,
};

/** Choose RPM or RPS per scope. Burst defaults to one period's allowance.
 * The rolling window defaults to one minute. The day resets at midnight UTC. */
export type TenantPolicerOptions = Readonly<Partial<typeof limits>>;

function readLimits(value: object): TenantPolicerOptions {
  const options: Partial<typeof limits> = {};
  for (const [key, amount] of Object.entries(value)) {
    if (!Object.hasOwn(limits, key)) throw new Error(`Unknown tenantPolicer field: ${key}`);
    const field = key as keyof typeof limits;
    const min = field === "embeddingWindowMs" || field.endsWith("Burst") ? 1 : 0;
    if (!Number.isSafeInteger(amount) || amount < min || amount > limits[field]) {
      throw new Error(
        `tenantPolicer.${key} must be an integer between ${min} and ${limits[field]}`,
      );
    }
    if (amount > 0) options[field] = amount;
  }
  return options;
}

/** Shared validation for JSON configuration and direct, in-process callers. */
export function parseTenantPolicerOptions(value: unknown): TenantPolicerOptions | undefined {
  if (value === undefined) return;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("tenantPolicer must be a JSON object");
  }
  const options = readLimits(value);
  if (options.tenantRpm && options.tenantRps)
    throw new Error("tenantPolicer cannot combine tenantRpm and tenantRps");
  if (options.userRpm && options.userRps)
    throw new Error("tenantPolicer cannot combine userRpm and userRps");
  if (options.tenantRpm || options.tenantRps || options.userRpm || options.userRps) return options;
  if (options.embeddingTokensPerWindow || options.embeddingTokensPerDay) return options;
}

const messages = {
  tenant_rate_limit_exceeded: "Tenant request rate exceeded",
  user_rate_limit_exceeded: "User request rate exceeded",
  embedding_window_limit_exceeded: "Tenant rolling embedding token budget exceeded",
  embedding_daily_limit_exceeded: "Tenant daily embedding token budget exceeded",
  embedding_request_too_large:
    "Embedding request exceeds the entire budget. Reduce tokens before retrying",
};

type Reason = keyof typeof messages;
type Block = { code: Reason; waitMs: number };
const ALLOW = Object.freeze({ action: "allow" });

export type TenantPolicerDecision =
  | typeof ALLOW
  | {
      readonly action: "reject";
      readonly status: 429;
      readonly error: { readonly code: Reason; readonly message: string };
      readonly retryAfterSeconds: number;
      readonly headers: { readonly "Retry-After": string };
    };

interface RequestCost {
  readonly tenantId: string;
  readonly userId?: string;
  readonly embeddingTokens?: number;
}

interface Rate {
  refill: number;
  cost: number;
  capacity: number;
}

type Bucket = { at: number; credits: number };

// One request costs one period in milliseconds. This avoids fractional refill drift.
function rate(rpm?: number, rps?: number, burst?: number): Rate | undefined {
  const refill = rpm ?? rps;
  if (!refill) return;
  const cost = rpm ? MINUTE_MS : 1_000;
  return { refill, cost, capacity: (burst ?? refill) * cost };
}

function credits(rate: Rate | undefined, bucket: Bucket | undefined, now: number): number {
  if (!rate) return 0;
  if (!bucket) return rate.capacity;
  return Math.min(rate.capacity, bucket.credits + (now - bucket.at) * rate.refill);
}

function rateBlock(rate: Rate | undefined, available: number, code: Reason): Block | undefined {
  if (rate && available < rate.cost) return { code, waitMs: (rate.cost - available) / rate.refill };
}

function longer(a?: Block, b?: Block): Block | undefined {
  if (!a || !b) return a ?? b;
  return a.waitMs >= b.waitMs ? a : b;
}

class TenantUsage {
  bucket?: Bucket;
  readonly users = new Map<string | undefined, Bucket>();
  // Ordered by admission time, with at most one charge per millisecond.
  readonly window = new Map<number, number>();
  windowTokens = 0;
  dayTokens = 0;
  day = 0;

  hasDebt(): boolean {
    return Boolean(this.bucket || this.users.size || this.windowTokens || this.dayTokens);
  }

  expire(now: number, windowMs: number): void {
    const day = Math.floor(now / DAY_MS);
    if (day !== this.day) {
      this.day = day;
      this.dayTokens = 0;
    }
    for (const [at, count] of this.window) {
      if (at > now - windowMs) break;
      this.windowTokens -= count;
      this.window.delete(at);
    }
  }

  windowBlock(tokens: number, limit: number, windowMs: number, now: number): Block | undefined {
    let needed = tokens - (limit - this.windowTokens);
    if (needed <= 0) return;
    // A large request may need several charges to expire before it fits.
    for (const [at, count] of this.window) {
      needed -= count;
      if (needed <= 0)
        return { code: "embedding_window_limit_exceeded", waitMs: windowMs - (now - at) };
    }
  }

  charge(tokens: number, options: TenantPolicerOptions, now: number): void {
    if (options.embeddingTokensPerWindow) {
      this.window.set(now, (this.window.get(now) ?? 0) + tokens);
      this.windowTokens += tokens;
    }
    if (options.embeddingTokensPerDay) this.dayTokens += tokens;
  }
}

/** No thresholds means no instance, timer, state or clock reads. */
export function createTenantPolicer(options?: TenantPolicerOptions, clock = Date.now) {
  const parsed = parseTenantPolicerOptions(options);
  return parsed && new TenantPolicer(parsed, clock);
}

export type TenantPolicerSnapshot = ReturnType<TenantPolicer["snapshot"]>;
export type { TenantPolicer };

/** One synchronous check and debit per admission, local to one JS isolate. */
class TenantPolicer {
  private readonly options: TenantPolicerOptions;
  private readonly clock: () => number;
  private readonly tenantRate?: Rate;
  private readonly userRate?: Rate;
  private readonly windowMs: number;
  private readonly tenants = new Map<string, TenantUsage>();
  private readonly rejectedByCode: Partial<Record<Reason, number>> = {};
  private allowedCount = 0;
  private rejectedCount = 0;
  private lastNow = 0;
  private nextSweep = 0;

  constructor(options: TenantPolicerOptions, clock: () => number) {
    this.options = options;
    this.clock = clock;
    this.tenantRate = rate(options.tenantRpm, options.tenantRps, options.tenantBurst);
    this.userRate = rate(options.userRpm, options.userRps, options.userBurst);
    this.windowMs = options.embeddingWindowMs ?? MINUTE_MS;
  }

  /** A missing user ID shares one anonymous bucket within its tenant. */
  admit(request: RequestCost): TenantPolicerDecision {
    return this.consume(request.tenantId, request.embeddingTokens ?? 0, request);
  }

  /** Charge a separate provider dispatch without spending another ingress credit. */
  reserveEmbedding(tenantId: string, tokens: number): TenantPolicerDecision {
    return this.consume(tenantId, tokens);
  }

  private consume(tenantId: string, tokens: number, request?: RequestCost): TenantPolicerDecision {
    if (!Number.isSafeInteger(tokens) || tokens < 0) {
      throw new RangeError("embeddingTokens must be a nonnegative safe integer");
    }
    const now = this.now();
    if (now >= this.nextSweep) this.sweep(now);
    const usage = this.tenants.get(tenantId) ?? new TenantUsage();
    usage.expire(now, this.windowMs);
    const budget = this.budgetBlock(usage, tokens, now);
    if (budget?.code === "embedding_request_too_large") return this.reject(budget);
    const block = request ? this.debitRequest(usage, request.userId, now, budget) : budget;
    if (block) return this.reject(block);

    if (tokens) usage.charge(tokens, this.options, now);
    if (usage.hasDebt()) this.tenants.set(tenantId, usage);
    this.allowedCount++;
    return ALLOW;
  }

  private debitRequest(
    usage: TenantUsage,
    userId: string | undefined,
    now: number,
    budget?: Block,
  ): Block | undefined {
    const tenant = credits(this.tenantRate, usage.bucket, now);
    const user = credits(this.userRate, usage.users.get(userId), now);
    const rateLimit = longer(
      rateBlock(this.tenantRate, tenant, "tenant_rate_limit_exceeded"),
      rateBlock(this.userRate, user, "user_rate_limit_exceeded"),
    );
    const block = longer(rateLimit, budget);
    if (block) return block;

    if (this.tenantRate) usage.bucket = { at: now, credits: tenant - this.tenantRate.cost };
    if (this.userRate) usage.users.set(userId, { at: now, credits: user - this.userRate.cost });
  }

  private budgetBlock(usage: TenantUsage, tokens: number, now: number): Block | undefined {
    const { embeddingTokensPerDay: daily, embeddingTokensPerWindow: rolling } = this.options;
    if ((daily && tokens > daily) || (rolling && tokens > rolling)) {
      return { code: "embedding_request_too_large", waitMs: 1_000 };
    }
    const dayBlock: Block | undefined =
      daily && tokens > daily - usage.dayTokens
        ? { code: "embedding_daily_limit_exceeded", waitMs: DAY_MS - (now % DAY_MS) }
        : undefined;
    return rolling
      ? longer(dayBlock, usage.windowBlock(tokens, rolling, this.windowMs, now))
      : dayBlock;
  }

  private reject({ code, waitMs }: Block): TenantPolicerDecision {
    this.rejectedCount++;
    this.rejectedByCode[code] = (this.rejectedByCode[code] ?? 0) + 1;
    const retryAfterSeconds = Math.ceil(waitMs / 1_000);
    return {
      action: "reject",
      status: 429,
      error: { code, message: messages[code] },
      retryAfterSeconds,
      headers: { "Retry-After": String(retryAfterSeconds) },
    };
  }

  private now(): number {
    const time = this.clock();
    if (!Number.isSafeInteger(time) || time < 0) throw new RangeError("Invalid clock timestamp");
    // A wall-clock rollback must not refill a bucket or reset the day twice.
    this.lastNow = Math.max(this.lastNow, time);
    return this.lastNow;
  }

  private sweep(now: number): void {
    this.nextSweep = now + MINUTE_MS;
    for (const [id, usage] of this.tenants) {
      usage.expire(now, this.windowMs);
      if (this.userRate) {
        for (const [user, bucket] of usage.users) {
          if (credits(this.userRate, bucket, now) === this.userRate.capacity)
            usage.users.delete(user);
        }
      }
      const rate = this.tenantRate;
      if (rate && credits(rate, usage.bucket, now) === rate.capacity) usage.bucket = undefined;
      if (!usage.hasDebt()) this.tenants.delete(id);
    }
  }

  snapshot() {
    const now = this.now();
    this.sweep(now);
    return {
      allowedCount: this.allowedCount,
      rejectedCount: this.rejectedCount,
      rejectedByCode: { ...this.rejectedByCode },
      tenants: Array.from(this.tenants, ([tenantId, usage]) => ({
        tenantId,
        activeUsers: usage.users.size,
        requestTokens: this.tenantRate
          ? Math.floor(credits(this.tenantRate, usage.bucket, now) / this.tenantRate.cost)
          : undefined,
        embeddingWindowTokens: usage.windowTokens,
        embeddingDayTokens: usage.dayTokens,
      })),
    };
  }
}
