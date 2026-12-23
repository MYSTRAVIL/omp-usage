import { afterAll, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const repo = mkdtempSync(join(tmpdir(), "omp-usage-snapshot-"));
afterAll(() => rmSync(repo, { recursive: true, force: true }));

function run(cmd: string[]): string {
  // A git hook's own GIT_DIR or GIT_INDEX_FILE would point these commands at another repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const result = Bun.spawnSync(cmd, { cwd: repo, env, stdout: "pipe", stderr: "pipe", windowsHide: true });
  if (result.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

test("the public snapshot leaves out agent memory, audit reports and maintenance lists", () => {
  const published = ["README.md", "docs/specs/design.md", "scripts/public-snapshot.ts"];
  const withheld = ["CLAUDE.md", "memory/MEMORY.md", "docs/audit-2026-12-23.md", "docs/todos.md", "docs/omp-update-todos.md", "docs/plans/plan.md"];
  for (const path of [...published, ...withheld]) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), `${path}\n`);
  }
  copyFileSync(resolve(import.meta.dir, "../scripts/public-snapshot.ts"), join(repo, "scripts/public-snapshot.ts"));
  run(["git", "init", "-q", "-b", "master"]);
  run(["git", "add", "-A"]);
  run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "files"]);
  run([process.execPath, "scripts/public-snapshot.ts", "Snapshot"]);

  expect(run(["git", "ls-tree", "-r", "--name-only", "public"]).split("\n").sort()).toEqual([...published].sort());
}, 60_000);
