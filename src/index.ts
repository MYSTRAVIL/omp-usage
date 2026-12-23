// One set of rules for showing `omp usage --json`: which figures, names, order, rounding, thresholds,
// pace and states. `parseUsage` turns omp's JSON into facts that do not depend on the clock, so an app
// may store or send them. `viewUsage` turns facts and the current time into what to draw: call it when
// you draw, never store its result.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A reading older than this is out of date. omp itself answers from a cache of about 5 minutes. */
export const STALE_MS = 15 * MINUTE;
/** An account that served a request this recently counts as in use. */
export const IN_USE_MS = 15 * MINUTE;
/** A saved reset that expires within this time is marked `soon`. */
export const EXPIRES_SOON_MS = 3 * DAY;
/** The default percent at which a meter warns. */
export const WARN_PERCENT = 80;
/** Within this many points of an even pace, usage is "on pace". */
export const PACE_BAND = 3;

const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  anthropic: "Claude",
  "openai-codex": "Codex",
  openai: "OpenAI",
  "google-gemini-cli": "Gemini",
  stencil: "omp pass",
};

/** What people call the provider: "Claude" for `anthropic`. An unknown one goes by its id. */
export function providerName(provider: string): string {
  return PROVIDER_NAMES[provider] ?? provider;
}

// ---- Facts ----

/** One limit of an account. */
export interface LimitFact {
  /** omp's id, such as `anthropic:7d:fable`. */
  id: string;
  /** Such as "5 hours", "Week" or "Fable week". Limits of one provider with the same label belong together. */
  label: string;
  /** Used share, 0 to 1. */
  used: number;
  /** omp says the limit is used up. */
  exhausted?: boolean;
  resetsAt?: number;
  /** The window's length. With `resetsAt` it gives the pace. */
  windowMs?: number;
}

/** A saved reset the account can spend. */
export interface ResetFact {
  /** Ids of the limits it empties. Absent when the provider does not say. */
  clears?: string[];
  expiresAt?: number;
  /** How many such resets are left. */
  count: number;
}

/** One account of one provider. Holds no full email address and no token. */
export interface AccountFact {
  /** Stable across readings on one machine: `<provider>:<account id, email or credential number>`. */
  id: string;
  provider: string;
  /** The user's own name for the account. */
  name?: string;
  /** The plan as omp names it, without the provider: "Max 20x". */
  plan?: string;
  /** Tells accounts apart when they have no name: omp's redacted email (`my*`), or the part before the @. */
  hint?: string;
  /** omp's number for the login on this machine. */
  credentialId?: number;
  /** How much a full week of this account holds, in any unit that is the same for all accounts. */
  size?: number;
  /** When omp fetched the reading. */
  fetchedAt?: number;
  /** When omp last served a request from this account. omp drops it at each full fetch: see `carryOver`. */
  servedAt?: number;
  limits: LimitFact[];
  resets: ResetFact[];
}

export interface ParseOptions {
  /** Account email or id -> the user's name for it. Emails match omp's redacted output too. */
  names?: Readonly<Record<string, string>>;
  /** Account email -> how much its week holds. A size measured on another plan is ignored. */
  sizes?: Readonly<Record<string, AccountSize>>;
}

export interface AccountSize {
  size: number;
  plan?: string;
}

type Json = Readonly<Record<string, unknown>>;

const record = (value: unknown): Json => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {});
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);
const finite = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const time = (value: unknown): number | undefined => {
  const ms = typeof value === "string" ? Date.parse(value) : value;
  return finite(ms);
};

/** `value` without a leading provider name: "Claude 7 Day" under "Claude" reads "7 Day", the name alone "". */
function afterName(value: string, name: string): string {
  if (value === name) return "";
  return value.startsWith(`${name} `) ? value.slice(name.length + 1).trim() : value;
}

/** What people call a window: "5 hours", "Day", "Week", "Month"; otherwise omp's label. */
function windowName(label: string | undefined, durationMs: number | undefined): string | undefined {
  if (durationMs !== undefined && durationMs > 0) {
    const days = durationMs / DAY;
    if (days === 7) return "Week";
    if (days === 1) return "Day";
    if (days >= 28 && days <= 31) return "Month";
    const hours = durationMs / HOUR;
    if (hours < 24 && Number.isInteger(hours)) return hours === 1 ? "Hour" : `${hours} hours`;
  }
  if (label && /^(weekly|7 days?)$/i.test(label)) return "Week";
  if (label && /^monthly$/i.test(label)) return "Month";
  return label;
}

/**
 * A limit's label. omp's label often only repeats the provider and the window ("Claude 7 Day", "omp pass"):
 * then the window's name says it all, and "7 Day (Fable)" becomes "Fable week". Any other label stays.
 */
function limitLabel(raw: string | undefined, provider: string, windowLabel: string | undefined, windowMs: number | undefined): string {
  const own = afterName(raw ?? "", provider);
  const window = windowName(windowLabel, windowMs);
  if (!window) return own || provider;
  if (!own || own.toLowerCase() === windowLabel?.toLowerCase()) return window;
  const scoped = /^(.*?) \((.+)\)$/.exec(own);
  if (scoped?.[1] && scoped[2] && scoped[1].toLowerCase() === windowLabel?.toLowerCase()) {
    return `${scoped[2]} ${window.charAt(0).toLowerCase()}${window.slice(1)}`;
  }
  return own;
}

/** The used share, or undefined for a limit without one, such as a credit balance. */
function usedShare(amount: Json): number | undefined {
  const used = finite(amount.used);
  const limit = finite(amount.limit);
  const remaining = finite(amount.remainingFraction);
  const share =
    finite(amount.usedFraction) ??
    (used !== undefined && limit !== undefined && limit > 0 ? used / limit : undefined) ??
    (used !== undefined && amount.unit === "percent" ? used / 100 : undefined) ??
    (remaining !== undefined ? 1 - remaining : undefined);
  return share === undefined ? undefined : Math.min(1, Math.max(0, share));
}

function parseLimits(raw: unknown, provider: string): LimitFact[] {
  const parsed = list(raw).flatMap((entry, i) => {
    const limit = record(entry);
    const used = usedShare(record(limit.amount));
    if (used === undefined) return [];
    const window = record(limit.window);
    const windowLabel = text(window.label);
    const duration = finite(window.durationMs);
    const windowMs = duration !== undefined && duration > 0 ? duration : undefined;
    const resetsAt = time(window.resetsAt);
    const label = limitLabel(text(limit.label), provider, windowLabel, windowMs);
    const fact: LimitFact = {
      id: text(limit.id) ?? `limit-${i + 1}`,
      label,
      used,
      ...(limit.status === "exhausted" ? { exhausted: true } : {}),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      ...(windowMs !== undefined ? { windowMs } : {}),
    };
    return [{ fact, window: windowName(windowLabel, windowMs) }];
  });
  // Two limits of one account must not share a label: the window tells them apart, then a number.
  const labels = parsed.map((p) => p.fact.label);
  const taken = new Set<string>();
  return parsed.map(({ fact, window }) => {
    let label = fact.label;
    if (labels.indexOf(label) !== labels.lastIndexOf(label) && window && window !== label) label = `${label} (${window})`;
    const base = label;
    for (let n = 2; taken.has(label); n++) label = `${base} ${n}`;
    taken.add(label);
    return label === fact.label ? fact : { ...fact, label };
  });
}

function parseResets(raw: unknown): ResetFact[] {
  const credits = record(raw);
  if (Array.isArray(credits.credits) && credits.credits.length > 0) {
    return credits.credits.flatMap((entry) => {
      const credit = record(entry);
      const count = finite(credit.remainingCount) ?? 1;
      if ((text(credit.status) ?? "available") !== "available" || count < 1) return [];
      const clears = list(credit.clears).flatMap((id) => text(id) ?? []);
      const expiresAt = time(credit.expiresAt);
      return [{ count, ...(clears.length ? { clears } : {}), ...(expiresAt !== undefined ? { expiresAt } : {}) }];
    });
  }
  const count = finite(credits.availableCount) ?? 0;
  return count >= 1 ? [{ count }] : [];
}

/** Whether `value` is `known`, or omp's redaction of it: `my*`, or `my*9*` when two values start alike. */
function sameIdentity(value: string, known: string): boolean {
  const a = value.toLowerCase();
  const b = known.trim().toLowerCase();
  if (!a.includes("*")) return a === b;
  const parts = a.split("*");
  if (!b.startsWith(parts[0] ?? "")) return false;
  let from = parts[0]?.length ?? 0;
  for (const part of parts.slice(1)) {
    const at = b.indexOf(part, from);
    if (at < 0) return false;
    from = at + part.length;
  }
  return true;
}

/** The entry for one of the account's identities. A redacted one that fits several entries fits none. */
function lookUp<T>(entries: Readonly<Record<string, T>> | undefined, identities: readonly (string | undefined)[]): T | undefined {
  if (!entries) return undefined;
  for (const identity of identities) {
    if (!identity) continue;
    const hits = Object.entries(entries).filter(([known]) => sameIdentity(identity, known));
    if (hits.length === 1) return hits[0]?.[1];
  }
  return undefined;
}

/**
 * The accounts in the output of `omp usage --json`, with or without `--redact`. Throws when the text is
 * not that output. Limits without a used share (a credit balance) are left out.
 */
export function parseUsage(json: string, options: ParseOptions = {}): AccountFact[] {
  const root: unknown = JSON.parse(json);
  const reports = record(root).reports;
  if (!Array.isArray(reports)) throw new Error("not the output of `omp usage --json`: it has no reports");
  const taken = new Set<string>();
  return reports.map((entry, i) => {
    const report = record(entry);
    const provider = text(report.provider) ?? "unknown";
    const base = providerName(provider);
    const meta = record(report.metadata);
    const email = text(meta.email);
    const accountId = text(meta.accountId);
    const credentialId = finite(meta.credentialId);
    const plan = afterName(text(meta.subscriptionPlan) ?? "", base) || undefined;
    const name = text(lookUp(options.names, [email, accountId]));
    const measured = lookUp(options.sizes, [email]);
    const size = measured && measured.size > 0 && (!measured.plan || !plan || measured.plan === plan) ? measured.size : undefined;
    const hint = email?.split("@")[0];
    const fetchedAt = time(report.fetchedAt);
    const servedAt = time(meta.headersUpdatedAt);
    const key = `${provider}:${accountId ?? email ?? credentialId ?? i}`;
    let id = key;
    for (let n = 2; taken.has(id); n++) id = `${key}-${n}`;
    taken.add(id);
    return {
      id,
      provider,
      ...(name ? { name } : {}),
      ...(plan ? { plan } : {}),
      ...(hint ? { hint } : {}),
      ...(credentialId !== undefined ? { credentialId } : {}),
      ...(size !== undefined ? { size } : {}),
      ...(fetchedAt !== undefined ? { fetchedAt } : {}),
      ...(servedAt !== undefined ? { servedAt } : {}),
      limits: parseLimits(report.limits, base),
      resets: parseResets(report.resetCredits),
    };
  });
}

/**
 * `next`, with what only `previous` knew about the same accounts:
 * - `servedAt`: omp reports it only until its next full fetch, so without this the in-use mark would
 *   flicker off every few minutes.
 * - the limits, when the new report has none (its fetch failed): the last reading stays and goes stale.
 *
 * An account missing from `next` is gone. When a whole run of omp fails, keep `previous` as it is.
 */
export function carryOver(previous: readonly AccountFact[], next: readonly AccountFact[]): AccountFact[] {
  const known = new Map(previous.map((a) => [a.id, a]));
  return next.map((a) => {
    const before = known.get(a.id);
    if (!before) return a;
    const servedAt = Math.max(before.servedAt ?? 0, a.servedAt ?? 0);
    const { fetchedAt: _failed, ...identity } = a;
    const reading: AccountFact =
      a.limits.length || !before.limits.length
        ? a
        : { ...identity, limits: before.limits, resets: before.resets, ...(before.fetchedAt !== undefined ? { fetchedAt: before.fetchedAt } : {}) };
    return servedAt ? { ...reading, servedAt } : reading;
  });
}

// ---- View ----

/** `lasts`, `onPace`: usage reaches the reset. `runsOut`: not at this rate. `usedUp`: nothing is left. */
export type VerdictKind = "lasts" | "onPace" | "runsOut" | "usedUp";

export interface Meter {
  /** Used share for the bar, 0 to 1. */
  used: number;
  /** Used percent to print. 100 only when nothing is left. */
  percent: number;
  /** Where an even pace would be, 0 to 1. Absent when omp gives no window. */
  elapsed?: number;
  tone: "normal" | "warn" | "full";
  /** Absent for an old reading, a passed reset, and a limit without a window that has something left. */
  verdict?: { kind: VerdictKind; text: string };
  /** The exact pace: "38% under pace", "12% over pace" or "on pace". Absent when `verdict` cannot be told. */
  pace?: string;
  resetsAt?: number;
  /** "1d 16h", or "reset due" once the time has passed. */
  resetsIn?: string;
  /** The reset time has passed and the reading is from before it: do not print `percent`. */
  resetDue: boolean;
  /** A saved reset would empty this limit. */
  canReset: boolean;
  /** The reading is out of date. */
  stale: boolean;
}

/** One account's part of a limit. */
export interface AccountMeter extends Meter {
  accountId: string;
  /** The account's name alone: "first". */
  account: string;
  inUse: boolean;
  /** Age of an out-of-date reading: "40m". */
  age?: string;
}

/** One limit over all accounts of a provider that have it. */
export interface LimitView {
  label: string;
  /** All accounts together, weighted by how much each holds. `age`: of its newest reading, when all are out of date. */
  total: Meter & { age?: string };
  /** One per account, soonest reset first. */
  accounts: AccountMeter[];
}

/** One account with all its limits, for a layout that lists accounts. */
export interface AccountView {
  id: string;
  /** "first". Empty when the provider has one account without a name or plan. */
  name: string;
  /** "Claude first". */
  title: string;
  inUse: boolean;
  stale: boolean;
  age?: string;
  limits: (Meter & { label: string })[];
}

export interface SavedReset {
  accountId: string;
  account: string;
  /** What it empties: "Week + Fable week". Absent when the provider does not say. */
  clears?: string;
  count: number;
  expiresAt?: number;
  /** It expires within three days. */
  soon: boolean;
}

export interface ProviderView {
  provider: string;
  /** "Claude". */
  name: string;
  limits: LimitView[];
  accounts: AccountView[];
  /** Soonest expiry first. */
  savedResets: SavedReset[];
}

export interface ViewOptions {
  /** The percent at which a meter warns. Default 80. */
  warnPercent?: number;
  /** Number the accounts instead of naming them. */
  hideNames?: boolean;
}

/** Two largest units, zero units dropped, rounded up: "4d 5h", "4h", "12m". Never less than "1m". */
export function formatSpan(ms: number): string {
  const total = Math.max(1, Math.ceil(ms / MINUTE));
  const days = Math.floor(total / 1440);
  const hours = Math.floor((total % 1440) / 60);
  const minutes = total % 60;
  if (days) return hours ? `${days}d ${hours}h` : `${days}d`;
  if (hours) return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

/** How `formatClock` writes. An app with a date and time setting of its own passes `time` and `date`. */
export interface ClockFormat {
  /** For what `time` and `date` do not cover. Default: the system's. */
  locale?: string;
  time?: (at: Date) => string;
  date?: (at: Date) => string;
}

/** Local time of `at`: "6:34 PM" today, "Fri 9 AM" within a week, "Mar 9" later. */
export function formatClock(at: number, now: number, format: string | ClockFormat = {}): string {
  const { locale, time: writeTime, date: writeDate } = typeof format === "string" ? { locale: format } : format;
  const date = new Date(at);
  if (Math.abs(at - now) > 7 * DAY) return writeDate ? writeDate(date) : date.toLocaleDateString(locale, { month: "short", day: "numeric" });
  const twelveHour = new Intl.DateTimeFormat(locale, { hour: "numeric" }).resolvedOptions().hour12;
  const clock = writeTime
    ? writeTime(date)
    : date.toLocaleTimeString(locale, { hour: "numeric", ...(twelveHour && date.getMinutes() === 0 ? {} : { minute: "2-digit" }) });
  return date.toDateString() === new Date(now).toDateString() ? clock : `${date.toLocaleDateString(locale, { weekday: "short" })} ${clock}`;
}

/** Whole percent. 100 is kept for a limit that is really gone. */
function printPercent(used: number, full: boolean): number {
  // The mean of 5% and 2% comes out as 3.4999…: clear the float noise before rounding.
  return full || used >= 1 ? 100 : Math.min(99, Math.round(Number((used * 100).toPrecision(12))));
}

// How many Pro weeks one week of a Claude plan holds.
function planSize(account: AccountFact): number | undefined {
  if (account.provider !== "anthropic" || !account.plan) return undefined;
  const plan = account.plan.toLowerCase();
  if (plan === "max 20x" || plan === "ultra") return 10;
  if (plan === "max 5x") return 5;
  return plan === "pro" ? 1 : undefined;
}

/** Each account's weight: measured size, else plan size, else equal. One kind for all, never mixed. */
function weigh(accounts: readonly AccountFact[]): Map<AccountFact, number> {
  for (const size of [(a: AccountFact) => a.size, planSize]) {
    const sizes = accounts.map(size);
    if (sizes.every((s) => s !== undefined)) return new Map(accounts.map((a, i) => [a, sizes[i] ?? 1]));
  }
  return new Map(accounts.map((a) => [a, 1]));
}

interface Reading {
  used: number;
  full: boolean;
  elapsed?: number;
  windowMs?: number;
  resetsAt?: number;
  resetDue: boolean;
  stale: boolean;
  canReset: boolean;
}

function read(account: AccountFact, limit: LimitFact, now: number): Reading {
  const { resetsAt, windowMs } = limit;
  const resetDue = resetsAt !== undefined && resetsAt <= now;
  return {
    used: limit.used,
    full: limit.exhausted === true || limit.used >= 1,
    ...(resetsAt !== undefined && windowMs !== undefined
      ? { elapsed: Math.min(1, Math.max(0, 1 - (resetsAt - now) / windowMs)), windowMs }
      : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    resetDue,
    stale: isStale(account, now),
    canReset: account.resets.some((r) => (r.expiresAt === undefined || r.expiresAt > now) && r.clears?.includes(limit.id)),
  };
}

function isStale(account: AccountFact, now: number): boolean {
  return account.fetchedAt !== undefined && now - account.fetchedAt > STALE_MS;
}

/** The accounts' readings as one. An account whose reset has passed counts as empty again. */
function combine(readings: readonly Reading[], weights: readonly number[]): Reading {
  const sum = (of: (r: Reading) => number) => readings.reduce((total, r, i) => total + of(r) * (weights[i] ?? 1), 0);
  const all = weights.reduce((a, b) => a + b, 0);
  const resets = readings.flatMap((r) => (r.resetsAt !== undefined && !r.resetDue ? [r.resetsAt] : []));
  const windowMs = readings[0]?.windowMs;
  return {
    used: sum((r) => (r.resetDue ? 0 : r.full ? 1 : r.used)) / all,
    full: readings.every((r) => r.full && !r.resetDue),
    ...(windowMs !== undefined && readings.every((r) => r.elapsed !== undefined)
      ? { elapsed: sum((r) => (r.resetDue ? 0 : (r.elapsed ?? 0))) / all, windowMs }
      : {}),
    ...(resets.length ? { resetsAt: Math.min(...resets) } : {}),
    resetDue: readings.every((r) => r.resetDue),
    stale: readings.every((r) => r.stale),
    canReset: readings.some((r) => r.canReset),
  };
}

/** `ms` for an estimate: minutes are noise from ten hours on. */
function roughSpan(ms: number): string {
  return ms >= 10 * HOUR ? formatSpan(Math.round(ms / HOUR) * HOUR) : formatSpan(ms);
}

function verdictOf(r: Reading, now: number): Pick<Meter, "verdict" | "pace"> {
  if (r.stale || r.resetDue) return {};
  const points = r.elapsed === undefined ? undefined : Math.round((r.elapsed - r.used) * 100);
  const pace = points === undefined ? undefined : Math.abs(points) < PACE_BAND ? "on pace" : `${Math.abs(points)}% ${points > 0 ? "under" : "over"} pace`;
  const withPace = pace === undefined ? {} : { pace };
  if (r.full) return { verdict: { kind: "usedUp", text: "used up" }, ...withPace };
  if (points === undefined || r.elapsed === undefined || r.windowMs === undefined) return {};
  if (points > -PACE_BAND) return { verdict: points < PACE_BAND ? { kind: "onPace", text: "on pace" } : { kind: "lasts", text: "lasts" }, ...withPace };
  // At the average rate so far. Several accounts reset one by one, so past the next reset only the pace is sure.
  const left = ((1 - r.used) / r.used) * r.elapsed * r.windowMs;
  const known = r.resetsAt === undefined || now + left < r.resetsAt;
  return { verdict: { kind: "runsOut", text: known ? `runs out in ${roughSpan(left)}` : "over pace" }, ...withPace };
}

function meter(r: Reading, now: number, warnPercent: number): Meter {
  const told = verdictOf(r, now);
  const percent = printPercent(r.used, r.full);
  const tone = r.resetDue ? "normal" : r.full ? "full" : percent >= warnPercent || told.verdict?.kind === "runsOut" ? "warn" : "normal";
  return {
    used: r.resetDue ? 0 : r.full ? 1 : r.used,
    percent,
    ...(r.elapsed !== undefined && !r.resetDue ? { elapsed: r.elapsed } : {}),
    tone,
    ...told,
    ...(r.resetsAt !== undefined ? { resetsAt: r.resetsAt, resetsIn: formatSpan(r.resetsAt - now) } : {}),
    ...(r.resetDue ? { resetsIn: "reset due" } : {}),
    resetDue: r.resetDue,
    canReset: r.canReset,
    stale: r.stale,
  };
}

/** Names that tell the accounts of one provider apart: the user's, else the plan, else the hint, else a number. */
function nameAccounts(accounts: readonly AccountFact[], hideNames: boolean): string[] {
  const numbered = (i: number) => (accounts.length > 1 ? `#${i + 1}` : "");
  if (hideNames) return accounts.map((_, i) => numbered(i));
  let names = accounts.map((a) => a.name ?? a.plan ?? "");
  const repeats = (name: string) => names.indexOf(name) !== names.lastIndexOf(name);
  names = names.map((name, i) => (accounts[i]?.name || (name && !repeats(name)) ? name : ((accounts.length > 1 ? accounts[i]?.hint : undefined) ?? name)));
  return names.map((name, i) => (repeats(name) || (!name && accounts.length > 1) ? `${name} ${numbered(i)}`.trim() : name));
}

/** The reset that decides an account's place: that of its longest window. */
function mainReset(account: AccountFact): number {
  let best: LimitFact | undefined;
  for (const l of account.limits) if (l.resetsAt !== undefined && (!best || (l.windowMs ?? 0) > (best.windowMs ?? 0))) best = l;
  return best?.resetsAt ?? Number.POSITIVE_INFINITY;
}

/** What to draw now. Providers are sorted by name; a provider without any reading has no limits. */
export function viewUsage(facts: readonly AccountFact[], now: number, options: ViewOptions = {}): ProviderView[] {
  const warnPercent = options.warnPercent ?? WARN_PERCENT;
  const byProvider = new Map<string, AccountFact[]>();
  for (const fact of facts) {
    const group = byProvider.get(fact.provider);
    if (group) group.push(fact);
    else byProvider.set(fact.provider, [fact]);
  }
  const views = [...byProvider].map(([provider, unsorted]): ProviderView => {
    // Numbers follow the login order, so they stay when the order by reset changes.
    const unsortedNames = nameAccounts(unsorted, options.hideNames === true);
    const names = new Map(unsorted.map((a, i) => [a, unsortedNames[i] ?? ""]));
    const accounts = [...unsorted].sort((a, b) => {
      const [x, y] = [mainReset(a), mainReset(b)];
      return x === y ? 0 : x - y;
    });
    const weights = weigh(accounts);
    const base = providerName(provider);
    const inUse = (a: AccountFact) => a.servedAt !== undefined && now - a.servedAt <= IN_USE_MS;
    const age = (a: AccountFact) => (isStale(a, now) ? { age: formatSpan(now - (a.fetchedAt ?? now)) } : {});

    const byLabel = new Map<string, { limit: LimitFact; account: AccountFact }[]>();
    for (const account of accounts) {
      for (const limit of account.limits) {
        const members = byLabel.get(limit.label);
        if (members) members.push({ limit, account });
        else byLabel.set(limit.label, [{ limit, account }]);
      }
    }
    // Shortest window first; among equal windows the general limit comes before a model's ("Week", "Fable week").
    const order = (label: string) => {
      const limit = byLabel.get(label)?.[0]?.limit;
      return [limit?.windowMs ?? Number.MAX_VALUE, limit && label === windowName(undefined, limit.windowMs) ? 0 : 1] as const;
    };
    const labels = [...byLabel.keys()].sort((a, b) => order(a)[0] - order(b)[0] || order(a)[1] - order(b)[1]);

    return {
      provider,
      name: base,
      limits: labels.map((label) => {
        const members = byLabel.get(label) ?? [];
        const readings = members.map((m) => read(m.account, m.limit, now));
        const first = readings[0];
        const total = readings.length === 1 && first ? first : combine(readings, members.map((m) => weights.get(m.account) ?? 1));
        return {
          label,
          total: {
            ...meter(total, now, warnPercent),
            ...(total.stale ? { age: formatSpan(now - Math.max(...members.map((m) => m.account.fetchedAt ?? now))) } : {}),
          },
          accounts: members.map(({ account }, i) => ({
            ...meter(readings[i] ?? total, now, warnPercent),
            accountId: account.id,
            account: names.get(account) ?? "",
            inUse: inUse(account),
            ...age(account),
          })),
        };
      }),
      accounts: accounts.map((account) => {
        const name = names.get(account) ?? "";
        return {
          id: account.id,
          name,
          title: name ? `${base} ${name}` : base,
          inUse: inUse(account),
          stale: isStale(account, now),
          ...age(account),
          limits: labels.flatMap((label) =>
            account.limits.filter((l) => l.label === label).map((l) => ({ label, ...meter(read(account, l, now), now, warnPercent) })),
          ),
        };
      }),
      savedResets: accounts
        .flatMap((account) =>
          account.resets
            .filter((r) => r.expiresAt === undefined || r.expiresAt > now)
            .map((r): SavedReset => {
              // By id over all accounts: an account may not report a limit its reset clears.
              const cleared = labels.filter((label) => byLabel.get(label)?.some(({ limit }) => r.clears?.includes(limit.id)));
              return {
                accountId: account.id,
                account: names.get(account) ?? "",
                ...(cleared.length ? { clears: cleared.join(" + ") } : {}),
                count: r.count,
                ...(r.expiresAt !== undefined ? { expiresAt: r.expiresAt } : {}),
                soon: r.expiresAt !== undefined && r.expiresAt - now <= EXPIRES_SOON_MS,
              };
            }),
        )
        .sort((a, b) => (a.expiresAt ?? Number.MAX_VALUE) - (b.expiresAt ?? Number.MAX_VALUE)),
    };
  });
  return views.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
