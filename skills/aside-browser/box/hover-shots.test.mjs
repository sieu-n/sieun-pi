// A real runner hovers an element whose color a pointerleave resets, then takes a clipped page shot, a locator shot and an
// element handle shot. Each shot must show the hovered color and fire no pointerleave (hover-shots.mjs).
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

const PAGE = `<!doctype html><body style="margin:0"><div id="t" style="position:absolute;left:100px;top:100px;width:200px;height:200px;background:#0000ff"></div>
<div id="u" style="position:fixed;left:400px;top:600.5px;width:200px;height:200px;background:#0000ff"></div>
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

const middle = (base64) => {
  const png = PNG.sync.read(Buffer.from(base64, "base64"));
  const at = 4 * (png.width * (png.height >> 1) + (png.width >> 1));
  return [...png.data.subarray(at, at + 3)];
};

test("a clipped, locator or element screenshot of a hovered element keeps its hover, also one past the view by under 1 px", { skip: !hasXvfb, timeout: 120_000 }, async () => {
  const server = http.createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end(PAGE); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hover-shots-test-"));
  const { box, call, err } = runner(tmp);
  const exited = new Promise((r) => box.on("exit", r));
  try {
    await call(`await openTab("http://127.0.0.1:${server.address().port}/"); await page.hover("#t")`);
    const shots = {
      clip: "page.screenshot({ clip: { x: 100, y: 100, width: 200, height: 200 } })",
      locator: 'page.locator("#t").screenshot()',
      element: '(await page.$("#t")).screenshot({ type: "png" })',
      // #u ends at y 800.5, past the 800 px view by half a pixel, as demo.virev.ai's .fd does at 1440x900.
      past: '(await page.hover("#u"), await page.evaluate(() => { leaves.length = 0; }), await page.locator("#u").screenshot())',
    };
    for (const [name, shot] of Object.entries(shots)) {
      const out = await call(`const b = await ${shot}; console.log(JSON.stringify({ shot: b.toString("base64"), leaves: await page.evaluate(() => leaves) }))`).catch((e) => assert.fail(`${e}\n${err()}`));
      const { shot: image, leaves } = JSON.parse(out);
      assert.deepEqual(leaves, [], `the ${name} shot fired pointerleave at ${JSON.stringify(leaves)}`);
      assert.deepEqual(middle(image), [255, 0, 0], `the ${name} shot shows the element without its hover`);
      const size = PNG.sync.read(Buffer.from(image, "base64"));
      assert.deepEqual([size.width, size.height], [200, 200], `the ${name} shot's size`);
    }
  } finally {
    box.stdin.end();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
    box.kill("SIGKILL");
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
