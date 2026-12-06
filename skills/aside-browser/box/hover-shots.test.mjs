// A real runner hovers an element whose color a pointerleave resets, then takes a clipped page shot, a locator shot or an
// element handle shot of it. Each shot must show the hovered color and fire no pointerleave (hover-shots.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const BOX = new URL("./box.mjs", import.meta.url).pathname;
const { PNG } = createRequire(import.meta.url)("playwright-core/lib/utilsBundle");
const XVFB = path.join(os.homedir(), ".local/opt/xvfb/usr/bin/Xvfb-localxkb");
const hasXvfb = process.platform === "linux" && (fs.existsSync(XVFB) || (process.env.PATH || "").split(":").some((d) => d && fs.existsSync(path.join(d, "Xvfb"))));

// The view is 1280x800 (box.mjs). #u ends at y 800.09, past the view by 0.09 px, as demo.virev.ai's .fd ends at y 900.094 in a
// 1440x900 view. #v hangs 100 px below the view. #w is 1000 px tall, taller than the view.
const PAGE = `<!doctype html><body style="margin:0"><div id="t" style="position:absolute;left:100px;top:100px;width:200px;height:200px;background:#0000ff"></div>
<div id="u" style="position:fixed;left:400px;top:600.09px;width:200px;height:200px;background:#0000ff"></div>
<div id="v" style="position:fixed;left:700px;top:700px;width:200px;height:200px;background:#0000ff"></div>
<div id="w" style="position:absolute;left:1000px;top:900px;width:200px;height:1000px;background:#0000ff"></div>
<script>
window.leaves = [];
for (const t of document.querySelectorAll("div")) {
  t.addEventListener("pointerenter", () => { t.style.background = "#ff0000"; });
  t.addEventListener("pointerleave", (e) => { t.style.background = "#0000ff"; leaves.push([t.id, e.clientX, e.clientY]); });
}
</script>`;

function runner(tmp) {
  const box = spawn(process.execPath, [BOX], { env: { ...process.env, TMPDIR: tmp }, stdio: ["pipe", "pipe", "pipe"] });
  let buf = "";
  let err = "";
  const waiting = new Map();
  box.stdout.on("data", (d) => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
      const msg = JSON.parse(buf.slice(0, i));
      waiting.get(msg.id)?.(msg);
    }
  });
  box.stderr.on("data", (d) => { err += d; });
  box.stdin.on("error", () => {});
  let next = 0;
  const call = (code) => new Promise((resolve, reject) => {
    const id = ++next;
    waiting.set(id, (msg) => (msg.error ? reject(new Error(msg.error)) : resolve(msg.out)));
    box.stdin.write(JSON.stringify({ id, code }) + "\n");
  });
  return { box, call, err: () => err };
}

const middle = (png) => {
  const at = 4 * (png.width * (png.height >> 1) + (png.width >> 1));
  return [...png.data.subarray(at, at + 3)];
};

/** Opens PAGE in a fresh runner, and for each case hovers its element, takes its shot and checks the shot's hover and size. */
async function checkShots(cases) {
  const server = http.createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end(PAGE); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hover-shots-test-"));
  const { box, call, err } = runner(tmp);
  const exited = new Promise((r) => box.on("exit", r));
  try {
    await call(`await openTab("http://127.0.0.1:${server.address().port}/")`);
    for (const { name, hover, shot, size } of cases) {
      await call(`await page.hover(${JSON.stringify(hover)}); await page.evaluate(() => { leaves.length = 0; })`);
      const out = await call(`const b = await ${shot}; console.log(JSON.stringify({ shot: b.toString("base64"), leaves: await page.evaluate(() => leaves) }))`).catch((e) => assert.fail(`the ${name} shot: ${e}\n${err()}`));
      const { shot: image, leaves } = JSON.parse(out);
      const png = PNG.sync.read(Buffer.from(image, "base64"));
      assert.deepEqual(leaves, [], `the ${name} shot fired pointerleave at ${JSON.stringify(leaves)}`);
      assert.deepEqual(middle(png), [255, 0, 0], `the ${name} shot shows the element without its hover`);
      assert.deepEqual([png.width, png.height], size, `the ${name} shot's size`);
    }
  } finally {
    box.stdin.end();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
    box.kill("SIGKILL");
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test("a clipped, locator or element screenshot of a hovered element keeps its hover", { skip: !hasXvfb, timeout: 120_000 }, () => checkShots([
  { name: "clip", hover: "#t", shot: "page.screenshot({ clip: { x: 100, y: 100, width: 200, height: 200 } })", size: [200, 200] },
  { name: "locator", hover: "#t", shot: 'page.locator("#t").screenshot()', size: [200, 200] },
  { name: "element", hover: "#t", shot: '(await page.$("#t")).screenshot({ type: "png" })', size: [200, 200] },
]));

test("an element shot past the view by 0.09 px keeps its hover", { skip: !hasXvfb, timeout: 120_000 }, () => checkShots([
  { name: "0.09 px past", hover: "#u", shot: 'page.locator("#u").screenshot()', size: [200, 200] },
]));

test("a shot of a hovered element partly outside the view keeps its hover and shows the part in the view", { skip: !hasXvfb, timeout: 120_000 }, () => checkShots([
  { name: "clip partly outside", hover: "#v", shot: "page.screenshot({ clip: { x: 700, y: 700, width: 200, height: 200 } })", size: [200, 100] },
  { name: "element partly outside", hover: "#v", shot: 'page.locator("#v").screenshot()', size: [200, 100] },
  { name: "element taller than the view", hover: "#w", shot: 'page.locator("#w").screenshot()', size: [200, 800] },
]));
