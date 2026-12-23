import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AccountFact, carryOver, formatClock, formatSpan, type LimitFact, parseUsage, viewUsage } from "../src/index.js";
import { readAccountExtras } from "../src/node.js";
import real from "./fixtures/two-accounts.json" with { type: "json" };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = real.generatedAt;
const NAMES = { "first@example.com": "first", "second@example.com": "second" };
const SIZES = { "first@example.com": { size: 3408.43, plan: "Max 20x" }, "second@example.com": { size: 3160.56, plan: "Max 20x" } };

/** A limit whose window is `elapsed` (0 to 1) over at NOW. */
function limit(label: string, used: number, elapsed: number, windowMs = 7 * DAY): LimitFact {
  return { id: label, label, used, windowMs, resetsAt: NOW + (1 - elapsed) * windowMs };
}
function account(id: string, limits: LimitFact[], more: Partial<AccountFact> = {}): AccountFact {
  return { id, provider: "anthropic", name: id, fetchedAt: NOW, limits, resets: [], ...more };
}
const week = (facts: AccountFact[], now = NOW) => {
  const view = viewUsage(facts, now)[0]?.limits.find((l) => l.label === "Week");
  if (!view) throw new Error("no week");
  return view;
};
const report = (provider: string, limits: unknown[], metadata: object = {}, more: object = {}) =>
  parseUsage(JSON.stringify({ reports: [{ provider, fetchedAt: NOW, limits, metadata, ...more }] }));

test("two real accounts: weighted totals, rows by reset, the account in use, saved resets", () => {
  const [claude, ...others] = viewUsage(parseUsage(JSON.stringify(real), { names: NAMES, sizes: SIZES }), NOW);
  expect(others).toEqual([]);
  expect(claude?.name).toBe("Claude");
  expect(claude?.limits.map((l) => [l.label, l.total.percent, l.total.verdict?.text, l.total.pace])).toEqual([
    ["Week", 21, "lasts", "39% under pace"],
    ["Fable week", 4, "lasts", "56% under pace"],
  ]);
  expect(claude?.limits[0]?.accounts.map((a) => [a.account, a.percent, a.resetsIn, a.inUse])).toEqual([
    ["first", 38, "1d 16h", true],
    ["second", 2, "4d", false],
  ]);
  expect(claude?.savedResets.map((r) => [r.account, r.clears, r.count, r.soon])).toEqual([
    ["second", "Week + Fable week", 1, true],
    ["first", "Fable week", 1, false],
  ]);
  expect(claude?.accounts.map((a) => a.title)).toEqual(["Claude first", "Claude second"]);
});

test("omp's redacted output finds the same names and sizes, and no fact holds a full email", () => {
  const redacted = structuredClone(real);
  for (const r of redacted.reports) r.metadata.email = `${r.metadata.email.slice(0, 2)}*`;
  const facts = parseUsage(JSON.stringify(redacted), { names: NAMES, sizes: SIZES });
  expect(facts.map((a) => [a.name, a.size])).toEqual([["first", 3408.43], ["second", 3160.56]]);
  expect(JSON.stringify(parseUsage(JSON.stringify(real), { names: NAMES }))).not.toContain("@");
});

test("a redacted email that fits two known accounts gets neither name, and omp's longer mask tells them apart", () => {
  const names = { "anna@example.com": "work", "andy9@example.com": "home" };
  const named = (email: string) => parseUsage(JSON.stringify({ reports: [{ provider: "anthropic", metadata: { email } }] }), { names })[0]?.name;
  expect(named("an*")).toBeUndefined();
  expect(named("an*9*")).toBe("home");
});

test("labels name the window, keep a model, and leave other labels alone", () => {
  const raw = (label: string, windowLabel?: string, durationMs?: number) => ({ id: label, label, window: { label: windowLabel, durationMs }, amount: { usedFraction: 0.1 } });
  const labels = (provider: string, ...limits: unknown[]) => report(provider, limits)[0]?.limits.map((l) => l.label);
  expect(labels("anthropic", raw("Claude 5 Hour", "5 Hour", 5 * HOUR), raw("Claude 7 Day (Fable)", "7 Day", 7 * DAY))).toEqual(["5 hours", "Fable week"]);
  expect(labels("openai-codex", raw("7 days", "7 days", 7 * DAY), raw("5 hours (Spark)", "5 hours", 5 * HOUR))).toEqual(["Week", "Spark 5 hours"]);
  expect(labels("stencil", raw("omp pass", "5 Hour", 5 * HOUR), raw("omp pass", "Weekly", 7 * DAY))).toEqual(["5 hours", "Week"]);
  expect(labels("cursor", raw("Cursor Models", "Monthly"), raw("Other Models", "Monthly"))).toEqual(["Cursor Models", "Other Models"]);
  expect(labels("x", raw("Requests", "Weekly", 7 * DAY), raw("Requests", "5 Hour", 5 * HOUR))).toEqual(["Requests (Week)", "Requests (5 hours)"]);
  expect(labels("x", raw("Same"), raw("Same"))).toEqual(["Same", "Same 2"]);
});

test("a limit without a used share, such as a balance, is left out", () => {
  const amounts = [{ remaining: 12, unit: "credits" }, { used: 30, limit: 40 }, { used: 7, unit: "percent" }, { remainingFraction: 0.25 }];
  expect(report("x", amounts.map((amount, i) => ({ label: `L${i}`, amount })))[0]?.limits.map((l) => l.used)).toEqual([0.75, 0.07, 0.75]);
});

test("the verdict turns at three points from an even pace and at an empty limit", () => {
  const verdict = (used: number, elapsed: number) => week([account("a", [limit("Week", used, elapsed)])]).total;
  expect(verdict(0.47, 0.5).verdict?.kind).toBe("lasts");
  expect(verdict(0.48, 0.5).verdict?.kind).toBe("onPace");
  expect(verdict(0.52, 0.5).verdict?.kind).toBe("onPace");
  expect(verdict(0.52, 0.5).tone).toBe("normal");
  // 60% in 3.5 days: the other 40% last 2 days and 8 hours.
  expect(verdict(0.6, 0.5)).toMatchObject({ verdict: { kind: "runsOut", text: "runs out in 2d 8h" }, tone: "warn", pace: "10% over pace" });
  expect(verdict(0.8, 0.9).tone).toBe("warn");
  expect(verdict(1, 0.5)).toMatchObject({ percent: 100, tone: "full", verdict: { kind: "usedUp", text: "used up" } });
  expect(verdict(0, 0).verdict?.kind).toBe("onPace");
});

test("99.6% is not used up, and omp's `exhausted` is", () => {
  expect(week([account("a", [limit("Week", 0.996, 0.999)])]).total).toMatchObject({ percent: 99, tone: "warn" });
  expect(week([account("a", [{ ...limit("Week", 0.97, 0.5), exhausted: true }])]).total).toMatchObject({ percent: 100, tone: "full" });
});

test("accounts together: over pace names a time only before the next reset", () => {
  const both = (elapsed: number) => week([account("a", [limit("Week", 0.7, elapsed)]), account("b", [limit("Week", 0.7, elapsed)])]).total;
  expect(both(0.5).verdict?.text).toBe("runs out in 1d 12h");
  // a resets in 17 hours; at this rate the two together last longer than that.
  const mixed = week([account("a", [limit("Week", 0.95, 0.9)]), account("b", [limit("Week", 0.5, 0.3)])]).total;
  expect(mixed.verdict).toEqual({ kind: "runsOut", text: "over pace" });
});

test("one used-up account does not make the total used up", () => {
  const view = week([account("a", [limit("Week", 1, 0.5)]), account("b", [limit("Week", 0, 0.5)])]);
  expect(view.total).toMatchObject({ percent: 50, tone: "normal" });
  expect(view.accounts[0]?.tone).toBe("full");
});

test("half a point rounds up, float noise or not", () => {
  expect(week([account("a", [limit("Week", 0.05, 0.5)]), account("b", [limit("Week", 0.02, 0.5)])]).total.percent).toBe(4);
});

test("weights: measured sizes, else plans, else equal, and never a mix", () => {
  const total = (a: Partial<AccountFact>, b: Partial<AccountFact>) => week([account("a", [limit("Week", 1, 0.5)], a), account("b", [limit("Week", 0, 0.5)], b)]).total.percent;
  expect(total({ size: 300 }, { size: 100 })).toBe(75);
  expect(total({ size: 300, plan: "Max 5x" }, { plan: "Max 20x" })).toBe(33);
  expect(total({ size: 300, plan: "Max 5x" }, { plan: "Team" })).toBe(50);
  expect(parseUsage(JSON.stringify(real), { sizes: { "first@example.com": { size: 9, plan: "Pro" } } })[0]?.size).toBeUndefined();
});

test("an old reading gives its age and no verdict; the total keeps one while an account is fresh", () => {
  const old = account("b", [limit("Week", 0.1, 0.3)], { fetchedAt: NOW - 40 * MINUTE });
  const view = week([account("a", [limit("Week", 0.4, 0.7)]), old]);
  expect(view.accounts[1]).toMatchObject({ stale: true, age: "40m", percent: 10 });
  expect(view.accounts[1]?.verdict).toBeUndefined();
  expect(view.total.stale).toBe(false);
  expect(view.total.age).toBeUndefined();
  expect(week([old]).total.verdict).toBeUndefined();
  const older = account("a", [limit("Week", 0.4, 0.7)], { fetchedAt: NOW - 90 * MINUTE });
  expect(week([older, old]).total).toMatchObject({ stale: true, age: "40m" });
  expect(week([account("a", [limit("Week", 0.4, 0.7)], { fetchedAt: NOW - 15 * MINUTE })]).total.stale).toBe(false);
});

test("after its reset an account shows no old figure and counts as empty in the total", () => {
  const passed = account("a", [{ ...limit("Week", 0.9, 1), resetsAt: NOW }]);
  const view = week([passed, account("b", [limit("Week", 0.4, 0.5)])]);
  expect(view.accounts[0]).toMatchObject({ resetDue: true, resetsIn: "reset due", tone: "normal", used: 0 });
  expect(view.accounts[0]?.verdict).toBeUndefined();
  expect(view.total).toMatchObject({ percent: 20, resetDue: false, resetsAt: NOW + 3.5 * DAY });
  expect(week([passed]).total.resetDue).toBe(true);
  expect(week([passed, { ...passed, id: "b" }]).total).toMatchObject({ resetDue: true, resetsIn: "reset due" });
});

test("a limit without a window has a percent and no verdict until it is used up", () => {
  const total = (used: number) => viewUsage([account("a", [{ id: "x", label: "Requests", used }])], NOW)[0]?.limits[0]?.total;
  expect(total(0.4)).toEqual({ used: 0.4, percent: 40, tone: "normal", resetDue: false, canReset: false, stale: false });
  expect(total(1)?.verdict?.kind).toBe("usedUp");
});

test("limits go by window, the general one first; a limit only one account has keeps its place", () => {
  const facts = [account("a", [limit("Fable week", 0.1, 0.5), limit("Week", 0.1, 0.5)]), account("b", [limit("Week", 0.1, 0.6), limit("5 hours", 0.1, 0.5, 5 * HOUR)])];
  expect(viewUsage(facts, NOW)[0]?.limits.map((l) => [l.label, l.accounts.map((a) => a.account)])).toEqual([
    ["5 hours", ["b"]],
    ["Week", ["b", "a"]],
    ["Fable week", ["a"]],
  ]);
});

test("names: the user's, else the plan, else the email's, and numbers when hidden", () => {
  const titles = (facts: AccountFact[], hideNames = false) => viewUsage(facts, NOW, { hideNames })[0]?.accounts.map((a) => a.title);
  const bare = (id: string, more: Partial<AccountFact>): AccountFact => ({ id, provider: "anthropic", limits: [], resets: [], ...more });
  expect(titles([bare("1", { plan: "Pro", hint: "me" })])).toEqual(["Claude Pro"]);
  expect(titles([bare("1", {})])).toEqual(["Claude"]);
  expect(titles([bare("1", { plan: "Pro", hint: "me" }), bare("2", { plan: "Max 5x", hint: "you" })])).toEqual(["Claude Pro", "Claude Max 5x"]);
  expect(titles([bare("1", { plan: "Pro", hint: "me*" }), bare("2", { plan: "Pro", hint: "yo*" })])).toEqual(["Claude me*", "Claude yo*"]);
  expect(titles([bare("1", { plan: "Pro" }), bare("2", { plan: "Pro" })])).toEqual(["Claude Pro #1", "Claude Pro #2"]);
  // Hidden numbers follow the login order, not the order by reset.
  expect(titles([account("late", [limit("Week", 0, 0.1)]), account("early", [limit("Week", 0, 0.9)])], true)).toEqual(["Claude #2", "Claude #1"]);
  expect(titles([account("only", [])], true)).toEqual(["Claude"]);
});

test("saved resets: only a count, spent and expired ones, and the limit one would empty", () => {
  const codex = report("openai-codex", [], {}, { resetCredits: { availableCount: 2 } });
  expect(viewUsage(codex, NOW)[0]?.savedResets).toMatchObject([{ count: 2, soon: false }]);
  const iso = (ms: number) => new Date(NOW + ms).toISOString();
  const claude = report(
    "anthropic",
    [{ id: "anthropic:7d", label: "Claude 7 Day", window: { label: "7 Day", durationMs: 7 * DAY, resetsAt: NOW + DAY }, amount: { usedFraction: 1 } }],
    {},
    {
      resetCredits: {
        availableCount: 1,
        credits: [
          { status: "redeemed", remainingCount: 0, clears: ["anthropic:7d"], expiresAt: iso(DAY) },
          { status: "available", remainingCount: 1, clears: ["anthropic:7d"], expiresAt: iso(2 * DAY) },
        ],
      },
    },
  );
  const at = (now: number) => viewUsage(claude, now)[0];
  expect(at(NOW)?.savedResets).toHaveLength(1);
  expect(at(NOW)?.limits[0]?.total.canReset).toBe(true);
  expect(at(NOW + 3 * DAY)?.savedResets).toEqual([]);
  expect(at(NOW + 3 * DAY)?.limits[0]?.total.canReset).toBe(false);
});

test("a saved reset names a limit that only another account reports", () => {
  const holder = account("b", [limit("Week", 0.1, 0.5)], { resets: [{ count: 1, clears: ["Week", "Fable week", "unknown"] }] });
  const other = account("a", [limit("Week", 0.1, 0.6), limit("Fable week", 0.1, 0.6)]);
  expect(viewUsage([other, holder], NOW)[0]?.savedResets[0]?.clears).toBe("Week + Fable week");
});

test("the in-use mark outlives omp's next full fetch, then goes", () => {
  const before = [account("a", [limit("Week", 0.1, 0.5)], { servedAt: NOW })];
  const after = carryOver(before, [account("a", [limit("Week", 0.1, 0.5)])]);
  const inUse = (now: number) => week(after, now).accounts[0]?.inUse;
  expect(inUse(NOW + 14 * MINUTE)).toBe(true);
  expect(inUse(NOW + 16 * MINUTE)).toBe(false);
});

test("a report without limits keeps the account's last reading, which goes stale; a missing account is gone", () => {
  const before = [account("a", [limit("Week", 0.4, 0.5)]), account("b", [limit("Week", 0.1, 0.5)])];
  const after = carryOver(before, [account("a", [], { fetchedAt: NOW + 20 * MINUTE })]);
  expect(after).toHaveLength(1);
  expect(week(after, NOW + 20 * MINUTE).total).toMatchObject({ percent: 40, stale: true });
  expect(carryOver([account("a", [])], [account("a", [])])[0]?.limits).toEqual([]);
});

test("providers are sorted by name, and one without readings stays without limits", () => {
  const facts = [...report("stencil", []), ...report("anthropic", [])];
  expect(viewUsage(facts, NOW).map((p) => [p.name, p.limits.length, p.accounts.length])).toEqual([["Claude", 0, 1], ["omp pass", 0, 1]]);
});

test("output that is not a usage report throws", () => {
  expect(() => parseUsage("no usage")).toThrow();
  expect(() => parseUsage("{}")).toThrow("no reports");
});

test("spans and clock times", () => {
  expect([0, MINUTE, 90 * MINUTE, 4 * HOUR, DAY, 4 * DAY + 5 * HOUR].map(formatSpan)).toEqual(["1m", "1m", "1h 30m", "4h", "1d", "4d 5h"]);
  const noon = new Date(2026, 11, 23, 12, 0).getTime();
  // Intl separates "9" and "AM" with a narrow space.
  const clock = (at: number, locale: string) => formatClock(at, noon, locale).replace(/\s/g, " ");
  expect(clock(noon + 6 * HOUR + 34 * MINUTE, "en-US")).toBe("6:34 PM");
  expect(clock(noon + 45 * HOUR, "en-US")).toBe("Fri 9 AM");
  expect(clock(noon + 45 * HOUR, "de-DE")).toMatch(/^Fr 0?9:00$/);
  expect(clock(noon + 76 * DAY, "en-US")).toBe("Mar 9");
  const own = { locale: "en-US", time: () => "14:05", date: () => "2027-03-09" };
  expect([formatClock(noon + 45 * HOUR, noon, own), formatClock(noon + 76 * DAY, noon, own)]).toEqual(["Fri 14:05", "2027-03-09"]);
});

test("names and sizes come from files beside omp's, and broken or old ones count as missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-usage-"));
  try {
    expect(readAccountExtras(dir, NOW)).toEqual({ names: {}, sizes: {} });
    writeFileSync(join(dir, "usage-names.json"), JSON.stringify({ "a@example.com": " work ", "b@example.com": 3 }));
    writeFileSync(join(dir, "usage-sizes.json"), JSON.stringify({ written: NOW, accounts: { "a@example.com": { plan: "Pro", opus_usd: 300 }, "b@example.com": null } }));
    expect(readAccountExtras(dir, NOW)).toEqual({ names: { "a@example.com": "work" }, sizes: { "a@example.com": { size: 300, plan: "Pro" } } });
    expect(readAccountExtras(dir, NOW + 8 * DAY).sizes).toEqual({});
    writeFileSync(join(dir, "usage-names.json"), "{");
    expect(readAccountExtras(dir, NOW).names).toEqual({});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
