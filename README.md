# omp-usage

One set of rules for showing [oh-my-pi](https://omp.sh) plan usage. Several apps show the output of
`omp usage --json`. This package decides for all of them which figures appear, what they are called, in
which order, how they round, when they warn, whether usage lasts until the reset, and which resets are
saved. Each app only draws. No dependencies.

## Use

```ts
import { formatClock, parseUsage, viewUsage } from "@mystravil/omp-usage";
import { readAccountExtras } from "@mystravil/omp-usage/node";

// Facts: they do not depend on the clock. Store them or send them.
const facts = parseUsage(stdoutOfOmpUsageJson, readAccountExtras());

// What to draw now. Call it each time you draw; do not store the result.
for (const provider of viewUsage(facts, Date.now())) {
  for (const { label, total, accounts } of provider.limits) {
    console.log(provider.name, label, `${total.percent}%`, total.verdict?.text); // Claude Week 21% lasts
  }
}
```

- The main entry runs in a browser. `@mystravil/omp-usage/node` reads files and needs Node or Bun.
- ES modules and CommonJS both work.
- `omp usage --json --redact` works too. No fact holds a full email address.
- Pass each new reading through `carryOver(previous, next)`. It keeps the in-use mark steady and keeps an
  account's last reading when its new report is empty.

## Rules

| What | Rule |
|---|---|
| Labels | The window's name: "5 hours", "Week", "Fable week". Other labels of omp stay as they are. |
| Order | Providers by name. Limits by window, shortest first. Accounts by their weekly reset, soonest first. |
| Percent | Whole, used share. 100% only when nothing is left. |
| Accounts together | Weighted by measured size, else by plan size, else equally. |
| Verdict | "lasts", "on pace" (within 3 points of an even pace), "runs out in 16h", "used up". |
| Color | `warn` from 80% or when it will run out, `full` when used up. |
| Old reading | Out of date 15 minutes after omp fetched it: its age, no verdict. |
| Passed reset | `resetDue`: do not print the old percentage. The account counts as empty in the total. |
| In use | The account served a request in the last 15 minutes. |
| Saved resets | Soonest expiry first; `soon` within 3 days. `canReset` marks the limits one would empty. |

## Files beside omp's own

Both are optional and live in omp's agent directory (`~/.omp/agent`).

- `usage-names.json`: your names for your accounts, `{ "me@example.com": "work" }`. Without a name an
  account goes by its plan, and by the start of its email when two share a plan.
- `usage-sizes.json`: how much a full week of each account holds, for the weighted total:
  `{ "written": 1798040498293, "accounts": { "me@example.com": { "plan": "Max 20x", "opus_usd": 3400 } } }`.
  The unit only has to be the same for all accounts. Older than 7 days, it is ignored.

## Develop

`bun install`, then `bun run test` (type check and tests) and `bun run consumer` (builds, packs, and
proves the tarball in a throwaway app). Changes: `CHANGELOG.md`.
