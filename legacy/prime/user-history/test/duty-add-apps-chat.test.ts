// On 11-30 04:01 KST sw factory release-ea8ebd0 (c258) moved a duty row's schedule into row.duty, and add.ts still read row.schedule, so its
// line for agent factory's `add.ts ag_agent-factory agent-duties.duty.json` named no schedule. The fake server answers rows typed as DutyRow.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { DutyRow } from "../../../../apps/chat/web/src/lib/api/shared/duty.ts";

const AGENT = "ag_probe";
const HERE = fileURLToPath(new URL("..", import.meta.url));
const TSX = import.meta.resolve("tsx");
const run = promisify(execFile);
const definition = { name: "Probe system", text: "keep the probe up", helper: "sh probe.sh" };

let rows: DutyRow[] = [];
const posts: unknown[] = [];
let server: Server;
let base = "";
let root = "";

before(async () => {
  root = await mkdtemp(join(tmpdir(), "duty-add-apps-chat-"));
  server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const answer = (status: number, value: unknown): void => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
    if (request.url === `/api/agents/${AGENT}/config`) return answer(200, {});
    if (request.url !== `/api/agents/${AGENT}/duties`) return answer(404, { error: "no route" });
    if (request.method === "GET") return answer(200, { duties: rows });
    const action = JSON.parse(body) as { action: string; duty: unknown };
    posts.push(action);
    if (action.action === "set") {
      const now = Date.now();
      rows = [{ duty: { id: "d2", ...definition, schedule: { kind: "daily", at: "06:26" }, status: "active", createdAt: now, updatedAt: now, runCount: 0 }, nextAt: now + 3_600_000, running: false, runs: [] }];
      return answer(200, { duties: rows, result: "added d2" });
    }
    rows = rows.filter(row => row.duty.id !== action.duty);
    return answer(200, { duties: rows, result: `removed ${String(action.duty)}` });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server.close();
  await rm(root, { recursive: true, force: true });
});

const script = (name: string, args: string[]) =>
  run(process.execPath, ["--import", TSX, join(HERE, "scripts/duties", name), ...args], { env: { ...process.env, PI_HOST_CHAT_URL: base } });

test("add.ts sets a duty on the new chat and prints the schedule the server gave it", async () => {
  const file = join(root, "probe.duty.json");
  await writeFile(file, JSON.stringify(definition));
  const { stdout } = await script("add.ts", [AGENT, file]);
  assert.deepEqual(posts.at(-1), { action: "set", duty: definition });
  assert.equal(stdout, `added d2 "Probe system" in ${AGENT} daily 06:26, on the new chat ${base}/api/agents/${AGENT}/duties\n`);
});

test("remove.ts finds the duty by name in the new chat's rows and removes it by id", async () => {
  const { stdout } = await script("remove.ts", ["--name", "Probe system", "--chat", AGENT]);
  assert.deepEqual(posts.at(-1), { action: "remove", duty: "d2" });
  assert.equal(stdout, `removed d2 "Probe system" from ${AGENT}, on the new chat\n1 removed\n`);
});
