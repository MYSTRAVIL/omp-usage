// What omp does not know about an account, read from files beside omp's own. Needs Node or Bun; the
// main entry runs in a browser too.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AccountSize, ParseOptions } from "./index.js";

/** Measured sizes older than this are ignored: providers change how much a week holds. */
const SIZES_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

/** omp's agent directory: `PI_CODING_AGENT_DIR`, else `~/.omp/agent`. */
export function ompAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent");
}

function readObject(path: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
  } catch {
    // Both files are optional, and a broken one must not hide the usage itself.
    return {};
  }
}

/**
 * `names` and `sizes` for `parseUsage`, from two optional files in omp's agent directory:
 * - `usage-names.json`: `{ "<email>": "<name>" }`
 * - `usage-sizes.json`: `{ "written": <ms>, "accounts": { "<email>": { "plan": "Max 20x", "opus_usd": 3400 } } }`
 */
export function readAccountExtras(agentDir: string = ompAgentDir(), now: number = Date.now()): Required<ParseOptions> {
  const names: Record<string, string> = {};
  for (const [account, name] of Object.entries(readObject(join(agentDir, "usage-names.json")))) {
    if (typeof name === "string" && name.trim()) names[account] = name.trim();
  }
  const sizes: Record<string, AccountSize> = {};
  const measured = readObject(join(agentDir, "usage-sizes.json"));
  if (typeof measured.written === "number" && now - measured.written <= SIZES_MAX_AGE_MS && measured.accounts && typeof measured.accounts === "object") {
    for (const [account, entry] of Object.entries(measured.accounts as Record<string, { plan?: unknown; opus_usd?: unknown } | null>)) {
      if (typeof entry?.opus_usd !== "number" || !(entry.opus_usd > 0)) continue;
      sizes[account] = { size: entry.opus_usd, ...(typeof entry.plan === "string" ? { plan: entry.plan } : {}) };
    }
  }
  return { names, sizes };
}
