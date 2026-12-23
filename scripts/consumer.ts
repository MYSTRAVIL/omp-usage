// Proves the package works the way its apps consume it: build, pack, install the tarball into a
// throwaway app, type-check that app under each module system, run it under Node as an ES module and as
// CommonJS, and bundle the main entry for a browser. Leaves the tarball in pack/.
// Usage: bun scripts/consumer.ts
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const tsc = join(root, "node_modules", "typescript", "bin", "tsc");

function run(cmd: string[], cwd: string): string {
  const result = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe", windowsHide: true });
  const out = `${result.stdout.toString()}${result.stderr.toString()}`;
  if (result.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed in ${cwd}:\n${out}`);
  return out;
}

function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`consumer check failed: ${what}`);
  console.log(`ok: ${what}`);
}

run(["bun", "run", "build"], root);
rmSync(join(root, "pack"), { recursive: true, force: true });
run(["bun", "pm", "pack", "--destination", "pack", "--quiet"], root);
const tarball = readdirSync(join(root, "pack")).find((f) => f.endsWith(".tgz"));
if (!tarball) throw new Error("bun pm pack wrote no tarball");
const tarballPath = join(root, "pack", tarball);
const files = run(["tar", "-tzf", tarballPath], root).split(/\r?\n/).filter(Boolean);
check(!files.some((f) => /^package\/(src|test|memory|scripts|docs)\//.test(f)), "the tarball ships no source, tests, memory, docs or scripts");

const app = mkdtempSync(join(tmpdir(), "omp-usage-consumer-"));
try {
  const manifest = (type: string) =>
    JSON.stringify({ name: "consumer", private: true, type, dependencies: { "@mystravil/omp-usage": `file:${tarballPath}` } });
  await Bun.write(join(app, "package.json"), manifest("module"));
  run(["bun", "install"], app);
  await Bun.write(
    join(app, "app.ts"),
    `import { parseUsage, viewUsage, type ProviderView } from "@mystravil/omp-usage";
import { readAccountExtras } from "@mystravil/omp-usage/node";
const usage = JSON.stringify({ reports: [{ provider: "anthropic", limits: [{ id: "a", label: "Claude 7 Day", amount: { usedFraction: 0.4 }, window: { label: "7 Day", durationMs: 604800000, resetsAt: 604800000 } }] }] });
const views: ProviderView[] = viewUsage(parseUsage(usage, readAccountExtras("nowhere")), 302400000);
console.log(views[0]?.name, views[0]?.limits[0]?.label, views[0]?.limits[0]?.total.verdict?.text);
`,
  );
  // tsc checks what the app would resolve; Node's own types are not part of this package.
  const tsconfig = (module: string, moduleResolution: string, outDir?: string) =>
    JSON.stringify({ compilerOptions: { strict: true, noEmit: !outDir, outDir, types: [], lib: ["ES2022", "DOM"], skipLibCheck: false, target: "ES2022", module, moduleResolution }, files: ["app.ts"] });
  const systems = [
    ["module", "ESNext", "bundler", undefined],
    ["module", "NodeNext", "NodeNext", "out-esm"],
    ["commonjs", "NodeNext", "NodeNext", undefined],
    ["commonjs", "CommonJS", "node10", "out-cjs"],
  ] as const;
  const node = process.platform === "win32" && (await Bun.file("C:\\dev\\nodejs\\node.exe").exists()) ? "C:\\dev\\nodejs\\node.exe" : "node";
  for (const [type, module, resolution, out] of systems) {
    await Bun.write(join(app, "package.json"), manifest(type));
    await Bun.write(join(app, "tsconfig.json"), tsconfig(module, resolution, out));
    run(["bun", tsc, "-p", "tsconfig.json"], app);
    check(true, `a ${type} app type-checks with ${module}/${resolution}`);
    if (!out) continue;
    const said = run([node, join(out, "app.js")], app).trim();
    check(said === "Claude Week lasts", `it runs under Node (${said})`);
  }
  await Bun.write(join(app, "page.ts"), `export { parseUsage, viewUsage } from "@mystravil/omp-usage";\n`);
  const bundle = await Bun.build({ entrypoints: [join(app, "page.ts")], target: "browser", format: "esm" });
  const code = await bundle.outputs[0]?.text();
  check(bundle.success && !!code && !/node:/.test(code), "the main entry bundles for a browser without Node modules");
} finally {
  rmSync(app, { recursive: true, force: true });
}
console.log(`consumer test passed: pack/${tarball}`);
