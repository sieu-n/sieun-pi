// Watches the conversations the hello lists as working on the chat at <base> for <seconds>, as a page that follows them does, and prints
// what the socket brought for each: the `items` and `items_delta` frames, their bytes, and the steps' own bytes (the JSON of each step
// counted once, at the size it had when the turn was last seen). It sends only watch commands. GET /api/debug/events counts what goes to
// every page, so this is the count of what a watching page gets (server/app.ts `itemsChanged`). With `delta` it asks for changes, as the
// page does; without, it gets whole lists, as a page loaded before 12-01. A run of 12-01 before the change:
// ~/work/p466-mac-memory/p466-turn-steps/live-before.txt.
//   node apps/chat/scripts/live-items.mjs <seconds> [delta|whole] [base]
const [seconds = "180", form = "", base = "ws://127.0.0.1:5184"] = process.argv.slice(2);
const url = new URL("/api/live", base);
if (form === "delta") url.searchParams.set("items", "delta");
const socket = new WebSocket(url);
const by = new Map();
const sumOf = id => by.get(id) ?? by.set(id, { frames: 0, bytes: 0, deltaFrames: 0, deltaBytes: 0, steps: new Map(), first: undefined, biggest: 0 }).get(id);
let watched = 0;
const from = Date.now();
const noteSteps = (sum, item) => {
  if (item?.kind !== "turn" || !Array.isArray(item.steps)) return;
  sum.first ??= item.steps.length;
  item.steps.forEach((step, at) => sum.steps.set(`${item.id}:${at}`, JSON.stringify(step).length));
};
socket.onmessage = ({ data }) => {
  const text = String(data);
  const type = text.match(/^\{"type":"([^"]+)"/)?.[1];
  if (type === "hello") {
    const event = JSON.parse(text);
    const working = [...(event.conversations ?? []), ...(event.jobs ?? [])].filter(row => row.status === "working").map(row => row.id);
    for (const id of new Set(working)) {
      socket.send(JSON.stringify({ type: "watch", conversation: id }));
      watched += 1;
    }
    console.error(`watching ${watched} working conversations`);
    return;
  }
  if (type !== "items" && type !== "items_delta") return;
  const event = JSON.parse(text);
  const sum = sumOf(event.conversation);
  if (type === "items") {
    sum.frames += 1;
    sum.bytes += text.length;
    sum.biggest = Math.max(sum.biggest, text.length);
    for (const item of event.items) noteSteps(sum, item);
  } else {
    sum.deltaFrames += 1;
    sum.deltaBytes += text.length;
    for (const item of event.items ?? []) noteSteps(sum, item);
    for (const delta of event.deltas ?? []) for (const [at, step] of delta.list?.steps?.at ?? []) sum.steps.set(`${delta.id}:${at}`, JSON.stringify(step).length);
  }
};
socket.onerror = e => console.error("error", e.message ?? e.type);
setTimeout(() => {
  const secs = (Date.now() - from) / 1000;
  let all = 0, allSteps = 0, frames = 0;
  const rows = [...by].map(([id, sum]) => {
    const stepBytes = [...sum.steps.values()].reduce((a, b) => a + b, 0);
    all += sum.bytes + sum.deltaBytes;
    allSteps += stepBytes;
    frames += sum.frames + sum.deltaFrames;
    return { id, ...sum, steps: sum.steps.size, stepBytes };
  }).sort((a, b) => b.bytes + b.deltaBytes - a.bytes - a.deltaBytes);
  console.log(`${watched} watched, ${by.size} sent items, ${frames} frames, ${(all / 1024).toFixed(0)} KB in ${secs.toFixed(0)} s = ${(all / 1024 / secs * 60).toFixed(0)} KB a minute; steps seen ${(allSteps / 1024).toFixed(0)} KB`);
  for (const row of rows) {
    console.log(`${row.id.padEnd(44)} items ${String(row.frames).padStart(4)} frames ${(row.bytes / 1024).toFixed(1).padStart(8)} KB (biggest ${(row.biggest / 1024).toFixed(1)} KB)  delta ${String(row.deltaFrames).padStart(4)} frames ${(row.deltaBytes / 1024).toFixed(1).padStart(8)} KB  steps ${row.first ?? 0} to ${row.steps}, ${(row.stepBytes / 1024).toFixed(1)} KB`);
  }
  socket.close();
  process.exit(0);
}, Number(seconds) * 1000);
