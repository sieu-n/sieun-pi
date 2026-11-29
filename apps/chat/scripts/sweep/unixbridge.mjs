// Listens on a unix socket and pipes each connection to a TCP port on the box, so a container in its own network namespace (with netem
// on its loopback) can reach the chat server through a mounted socket. With a third argument it appends its own event loop lag there:
// one line { at, max } for each second whose worst 100 ms timer came over 20 ms late, and one line every 10 s either way, so score.mjs
// can tell a call that waited in this process from one that waited in the chat server.
// Usage: node unixbridge.mjs <socket path> <target port> [lag.jsonl]
import net from "node:net";
import { appendFile, rmSync } from "node:fs";
const [path, target, lagFile] = process.argv.slice(2);
rmSync(path, { force: true });
net.createServer(client => {
  const server = net.connect(Number(target), "127.0.0.1");
  client.setNoDelay(true); server.setNoDelay(true);
  client.pipe(server); server.pipe(client);
  client.on("error", () => server.destroy()); server.on("error", () => client.destroy());
}).listen(path, () => console.log(`${path} -> ${target}`));
if (lagFile) {
  let due = performance.now() + 100, max = 0, ticks = 0, quiet = 0;
  setInterval(() => {
    const t = performance.now();
    max = Math.max(max, Math.round(t - due));
    due = t + 100;
    if (++ticks < 10) return;
    if (max > 20 || ++quiet >= 10) { appendFile(lagFile, JSON.stringify({ at: Date.now(), max: Math.max(0, max) }) + "\n", () => {}); quiet = 0; }
    max = 0; ticks = 0;
  }, 100);
}
