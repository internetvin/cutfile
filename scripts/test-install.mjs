// Install the packed npm package the way a person would, then use the CLI, the MCP server and the library.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "cutfile install "));
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: dir, encoding: "utf8", ...opts });
const npm = (args, cwd = dir) =>
  process.platform === "win32"
    ? run("npm", args.map((a) => `"${a}"`), { cwd, shell: true })
    : run("npm", args, { cwd });

try {
  npm(["pack", "--pack-destination", dir], root);
  const tarball = readdirSync(dir).find((f) => f.endsWith(".tgz"));
  writeFileSync(join(dir, "package.json"), '{"private":true,"type":"module"}');
  npm(["install", "--no-audit", "--no-fund", `./${tarball}`]);

  const bin = join(dir, "node_modules", "@cutfile", "cli", "bin", "cutfile.mjs");
  const cutfile = (...args) => run(process.execPath, [bin, ...args], { stdio: ["pipe", "pipe", "pipe"] });
  run("ffmpeg", [
    "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=s=320x180:d=4:r=24",
    "-f", "lavfi", "-i", "sine=d=4", "-shortest", "clip.mp4",
  ]);
  cutfile("init", "film.cut", "clip.mp4");
  writeFileSync(
    join(dir, "patch.json"),
    '{"ops":[{"op":"trim_node","nodeId":"clip_01","trimEnd":1,"asNewOptionKey":"tight"}]}'
  );
  cutfile("edit", "film.cut", "patch.json", "--commit", "Shorter");
  cutfile("comment", "film.cut", "Hold this", "--at", "1.5");
  assert.match(cutfile("tree", "film.cut"), /tight/);
  assert.match(cutfile("log", "film.cut"), /comment at 1\.500s\] Hold this/);
  assert.match(cutfile("export", "film.cut", "-", "--format", "otio"), /OTIO_SCHEMA/);
  cutfile("doctor", "film.cut");
  cutfile("render", "film.cut", "out.mp4", "--set", "clip_01_switch=tight");

  const html =
    '<body style="margin:0;background:transparent"><canvas id="c" width="320" height="180"></canvas><script>' +
    'window.renderFrame=(t)=>{const x=c.getContext("2d");x.fillStyle="#f00";x.fillRect(0,0,320,180)}</script>';
  writeFileSync(
    join(dir, "graphic.json"),
    JSON.stringify({ ops: [{ op: "add_code_overlay", overlayId: "title", html, nodeId: "clip_01", duration: 1 }] })
  );
  cutfile("edit", "film.cut", "graphic.json");
  for (const pass of ["first", "second"]) {
    const start = performance.now();
    assert.match(cutfile("render", "film.cut", "graphic.mp4"), /code overlays: 1/);
    console.log(`Render with a graphic, ${pass} run: ${((performance.now() - start) / 1000).toFixed(1)}s`);
  }
  const pixel = execFileSync("ffmpeg", [
    "-loglevel", "error", "-ss", "0.5", "-i", join(dir, "graphic.mp4"),
    "-frames:v", "1", "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
  ]);
  assert.ok(pixel[0] > 200 && pixel[1] < 60 && pixel[2] < 60, `Graphic is missing from the video: ${[...pixel]}`);

  assert.throws(() => cutfile("tree", "film.cut", "--set", "typo=tight"), /No switch named 'typo'/);
  const init = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}\n';
  assert.match(run(process.execPath, [bin, "mcp"], { input: init }), /serverInfo/);
  writeFileSync(
    join(dir, "sdk.js"),
    'import { Cutfile, resolveFilm } from "@cutfile/cli";\nconst f = Cutfile.open("film.cut");\nconsole.log(resolveFilm(f).duration_seconds);\nf.close();\n'
  );
  assert.equal(run(process.execPath, ["sdk.js"]).trim(), "4");
  console.log("Installed package works: CLI, render, MCP and library.");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
