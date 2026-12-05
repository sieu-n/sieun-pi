/**
 * For a spec that rewrites the hello's lists in its socket route: turns a fresh page's first-cut hello (`rest`, server/hello-lists.ts
 * `firstCut`) into one whole hello. The route asks the server for the whole lists itself, holds what the server sends meanwhile, and hands
 * `pass` one hello with the whole lists and no `rest` or `parts`, then the held messages in their order. The page then never asks for the
 * lists, so the rows the spec adds to its hello stay the page's lists.
 */
type Json = Record<string, unknown> & { type: string };

export function wholeHello(server: { send: (message: string) => void }, pass: (message: string) => void): (message: string | Buffer) => void {
  let held: { hello: Json; cutParts: number; lists?: Json; parts: number; jobs: unknown[]; conversations: unknown[]; queue: string[] } | undefined;
  return (message) => {
    const text = String(message);
    if (!held) {
      if (!text.startsWith('{"type":"hello"')) return pass(text);
      const hello = JSON.parse(text) as Json;
      if (!hello.rest) return pass(text);
      held = { hello, cutParts: (hello.parts as number | undefined) ?? 0, parts: 0, jobs: [], conversations: [], queue: [] };
      server.send(JSON.stringify({ type: "lists" }));
      return;
    }
    const type = /^\{"type":"([a-z_]+)"/.exec(text)?.[1];
    // The page drops a socket that answers no ping within 1.5 s (web/src/lib/api/live.svelte.ts), and the whole lists take longer than that at box load 400+.
    if (type === "pong") return pass(text);
    if (type === "list_part" && !held.lists && held.cutParts > 0) {
      held.cutParts -= 1;
      return;
    }
    if (type === "lists" || (type === "list_part" && held.lists)) {
      const part = JSON.parse(text) as Json;
      const lists = type === "lists" ? part : held.lists!;
      held.lists = lists;
      held.parts = type === "lists" ? ((part.parts as number | undefined) ?? 0) : held.parts - 1;
      held.jobs.push(...(part.jobs as unknown[]));
      held.conversations.push(...(part.conversations as unknown[]));
      if (held.parts > 0) return;
      const { rest: _rest, parts: _parts, ...head } = held.hello;
      const queue = held.queue;
      const whole = { ...head, jobs: held.jobs, conversations: held.conversations, times: lists.times };
      held = undefined;
      pass(JSON.stringify(whole));
      for (const one of queue) pass(one);
      return;
    }
    held.queue.push(text);
  };
}
