// Build plain JavaScript into dist/ for the npm package.
// Node runs TypeScript directly in a checkout, but refuses to inside node_modules.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const out = join(root, "dist");
rmSync(out, { recursive: true, force: true });
mkdirSync(out);
for (const name of readdirSync(join(root, "ts")).filter((f) => f.endsWith(".ts"))) {
  const js = stripTypeScriptTypes(readFileSync(join(root, "ts", name), "utf8"));
  writeFileSync(join(out, name.replace(/\.ts$/, ".js")), js.replace(/(["'])\.\/([\w-]+)\.ts\1/g, "$1./$2.js$1"));
}
