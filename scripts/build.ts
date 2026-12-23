// Builds dist/: ES modules and their types with tsc, then a CommonJS copy of each for apps that
// `require` (a VS Code extension). Usage: bun scripts/build.ts
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";

const root = resolve(import.meta.dir, "..");
const dist = join(root, "dist");
rmSync(dist, { recursive: true, force: true });
const tsc = Bun.spawnSync(["bun", join(root, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json"], {
  cwd: root,
  stdout: "inherit",
  stderr: "inherit",
  windowsHide: true,
});
if (tsc.exitCode !== 0) process.exit(1);

for (const name of ["index", "node"]) {
  const source = await Bun.file(join(dist, `${name}.js`)).text();
  const cjs = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  await Bun.write(join(dist, `${name}.cjs`), cjs.outputText.replaceAll("./index.js", "./index.cjs"));
  const types = await Bun.file(join(dist, `${name}.d.ts`)).text();
  await Bun.write(join(dist, `${name}.d.cts`), types.replaceAll("./index.js", "./index.cjs"));
}
