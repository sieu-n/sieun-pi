import type { BrowserContext, Page } from "@playwright/test";

/**
 * A spec's stand-in for the page's /api/live socket, run inside the page.
 *
 * `page.routeWebSocket` opens a routed socket only after the page asks the test process and the test process answers, and it hands every
 * server message through the test process too. At box load 480 and more that round trip passed the 2 s a try may take before the page drops
 * it (web/src/lib/api/live.svelte.ts `SHORT_TRY_LIFE_MS`), and the 1.5 s a ping waits for its pong (`PONG_WITHIN_MS`), so the page dropped
 * every try and never got a hello (first-hello.spec.ts, 46be29968). Here the page's WebSocket class is wrapped in an init script: the socket
 * goes to the real server at once, the spec's changes run in the page, and the test process only hears a copy of each message after the fact.
 *
 * `fromServer` and `fromPage` run in the page, so they reach only their arguments, as a function given to `page.evaluate` does: write them as
 * arrow functions and pass what they need as `arg`. Each returns the text to pass on, a list of texts, or null to drop the message. Pings and
 * pongs pass straight through and never reach them or the log.
 */
type Json = Record<string, unknown> & { type: string };

/** One page socket as `fromServer` and `fromPage` see it, in the page. */
export type RigSocket = {
  /** The socket's place among every socket this page opened since its first load, the shut tries included; a reload keeps counting. */
  index: number;
  url: string;
  /** Kept for the socket's life, for a change that holds messages. */
  state: Record<string, unknown>;
  /** The values `Live.set` gave, kept across reloads. */
  vars: Record<string, unknown>;
  /** Hands the page a message as if the server sent it. */
  toPage: (text: string) => void;
  /** Sends the server a message as if the page sent it. */
  toServer: (text: string) => void;
  /** Ends the socket as the server does with a close frame (1000), or as a network drop does (1006). */
  close: (code?: number) => void;
};
export type Change<A> = (text: string, socket: RigSocket, arg: A) => string | readonly string[] | null;

export type LiveOptions<A = undefined> = {
  /** The origin, such as http://127.0.0.1:5190, the page's sockets go to in place of its own. */
  server?: string;
  /** The page's sockets never open, so it reads everything over HTTP, until `Live.shut(false)`. */
  shut?: boolean;
  /** A hello handed to the page in the same task as the open; the server's own first hello is dropped. */
  hello?: string;
  /** Turns a fresh page's first-cut hello into one whole hello (server/hello-lists.ts `firstCut`), so the page never asks for the lists. */
  whole?: boolean;
  fromServer?: Change<A>;
  fromPage?: Change<A>;
  arg?: A;
};

/** One page socket as the test process heard of it. */
export type LiveSocket = {
  index: number;
  url: string;
  page: Page;
  /** The page never got this socket open: the spec shut it, or the page dropped the try. */
  opened: boolean;
  /** The close code the page saw, once it closed. */
  closed?: number;
  /** What the server sent, before `fromServer`, in its order. */
  heard: string[];
  /** What the page sent, before `fromPage`, in its order. */
  sent: string[];
};

export type Live = {
  /** Every socket this rig saw, in order; filled after the fact, so poll it. */
  sockets: LiveSocket[];
  /** The first hello each socket heard, parsed, for the sockets that heard one. */
  hellos: () => Json[];
  /** Hands the page a message on a socket (the newest one by default) as if the server sent it. */
  send: (text: string, index?: number) => Promise<void>;
  /** Sends the server a message on a socket as if the page sent it. */
  toServer: (text: string, index?: number) => Promise<void>;
  /** Ends a socket as the server does (1000, the default) or as a network drop does (1006); the page then opens its next one itself. */
  close: (index?: number, code?: number) => Promise<void>;
  /** Shuts the page's next sockets, or lets them open again. */
  shut: (on: boolean) => Promise<void>;
  /** Sets a value `fromServer` and `fromPage` read as `socket.vars[name]`, in every page of the rig. */
  set: (name: string, value: unknown) => Promise<void>;
  /** Runs `fn` in the page with a socket's RigSocket, such as to let go of messages a change held. */
  run: <T, B>(fn: (socket: RigSocket, arg: B) => T, arg: B, index?: number) => Promise<T>;
};

type PageConfig = { rig: string; binding: string; server?: string; shut: boolean; hello?: string; whole: boolean; vars: Record<string, unknown> };

let rigs = 0;

/** Installs the stand-in on a page or a whole context; call it before the page loads. */
export async function fakeLive<A = undefined>(target: Page | BrowserContext, options: LiveOptions<A> = {}): Promise<Live> {
  rigs += 1;
  const rig = `r${rigs}${Math.random().toString(36).slice(2, 6)}`;
  const binding = `__fakeLive_${rig}`;
  const sockets: LiveSocket[] = [];
  const byId = new Map<string, LiveSocket>();
  const vars: Record<string, unknown> = { shut: options.shut === true };
  await target.exposeBinding(binding, ({ page }, kind: string, id: string, index: number, text: string) => {
    if (kind === "try") {
      const socket: LiveSocket = { index, url: text, page, opened: false, heard: [], sent: [] };
      byId.set(id, socket);
      sockets.push(socket);
      return;
    }
    const socket = byId.get(id);
    if (!socket) return;
    if (kind === "open") socket.opened = true;
    else if (kind === "heard") socket.heard.push(text);
    else if (kind === "sent") socket.sent.push(text);
    else if (kind === "closed") socket.closed = Number(text);
  });
  const config: PageConfig = { rig, binding, server: options.server, shut: options.shut === true, hello: options.hello, whole: options.whole === true, vars };
  const source = (fn: unknown) => (fn ? String(fn) : "null");
  await target.addInitScript({ content: `(${pageSide.toString()})(${JSON.stringify(config)}, ${source(options.fromServer)}, ${source(options.fromPage)}, ${JSON.stringify(options.arg ?? null)});` });

  const pick = (index?: number): LiveSocket => {
    const socket = index === undefined ? sockets.at(-1) : sockets.find(one => one.index === index);
    if (!socket) throw new Error(`fakeLive: no socket ${index ?? "yet"}`);
    return socket;
  };
  const idOf = (socket: LiveSocket) => [...byId].find(([, one]) => one === socket)![0];
  // An expression, so the page runs `fn` with no eval of its own, which the page's script policy may refuse.
  const inPage = <T, B>(socket: LiveSocket, fn: (handle: RigSocket, arg: B) => T, arg: B): Promise<T> =>
    socket.page.evaluate(`(() => {
      const handle = window.__fakeLive?.[${JSON.stringify(rig)}]?.get(${JSON.stringify(idOf(socket))});
      if (!handle) throw new Error("fakeLive: socket ${socket.index} is not in this page load");
      return (${String(fn)})(handle, ${JSON.stringify(arg ?? null)});
    })()`) as Promise<T>;
  const pages = (): Page[] => ("pages" in target ? target.pages() : [target]).filter(page => !page.isClosed());
  const set = async (name: string, value: unknown) => {
    vars[name] = value;
    await Promise.all(pages().map(page => page.evaluate(({ rig, name, value }) => {
      const store = (window as unknown as { __fakeLiveVars?: Record<string, Record<string, unknown>> }).__fakeLiveVars?.[rig];
      if (!store) return;
      store[name] = value;
      sessionStorage.setItem(`fakeLive:${rig}:vars`, JSON.stringify(store));
    }, { rig, name, value }).catch(() => undefined)));
  };
  return {
    sockets,
    hellos: () => sockets.flatMap(socket => {
      const text = socket.heard.find(one => one.startsWith('{"type":"hello"'));
      return text ? [JSON.parse(text) as Json] : [];
    }),
    // Async, so a call before the socket exists rejects as a poll expects, and never throws before it returns.
    send: async (text, index) => inPage(pick(index), (handle, text) => handle.toPage(text), text),
    toServer: async (text, index) => inPage(pick(index), (handle, text) => handle.toServer(text), text),
    close: async (index, code = 1000) => inPage(pick(index), (handle, code) => handle.close(code), code),
    shut: on => set("shut", on),
    set,
    run: async (fn, arg, index) => inPage(pick(index), fn, arg),
  };
}

/** The init script. It runs in every frame of every load, before the page's own scripts, and sees only its arguments. */
function pageSide(config: PageConfig, fromServer: Change<unknown> | null, fromPage: Change<unknown> | null, arg: unknown): void {
  if (!/^https?:$/.test(location.protocol)) return;
  type Rig = { config: PageConfig; fromServer: Change<unknown> | null; fromPage: Change<unknown> | null; arg: unknown; vars: Record<string, unknown>; tell: (...args: unknown[]) => void };
  type Win = { __fakeLiveRigs?: Rig[]; __fakeLive?: Record<string, Map<string, RigSocket>>; __fakeLiveVars?: Record<string, Record<string, unknown>> } & Record<string, unknown>;
  const win = window as unknown as Win;
  const key = `fakeLive:${config.rig}`;
  const kept = sessionStorage.getItem(`${key}:vars`);
  const vars = kept ? (JSON.parse(kept) as Record<string, unknown>) : { ...config.vars };
  (win.__fakeLiveVars ??= {})[config.rig] = vars;
  (win.__fakeLive ??= {})[config.rig] = new Map();
  const tell = (...args: unknown[]) => {
    const call = win[config.binding] as ((...args: unknown[]) => Promise<unknown>) | undefined;
    void call?.(...args).catch(() => undefined);
  };
  const rigs = (win.__fakeLiveRigs ??= []);
  rigs.push({ config, fromServer, fromPage, arg, vars, tell });
  if (rigs.length > 1) return;

  const Native = window.WebSocket;
  const nativeSend = Native.prototype.send;
  const nativeClose = Native.prototype.close;
  const onopen = Object.getOwnPropertyDescriptor(Native.prototype, "onopen")!;
  const load = Math.random().toString(36).slice(2, 8);
  const isLive = (url: string | URL) => new URL(String(url), location.href).pathname === "/api/live";
  const kind = (text: string) => /^\{"type":"([a-z_]+)"/.exec(text)?.[1];
  const nextIndex = (rig: Rig): number => {
    const index = Number(sessionStorage.getItem(`fakeLive:${rig.config.rig}:count`) ?? 0);
    sessionStorage.setItem(`fakeLive:${rig.config.rig}:count`, String(index + 1));
    return index;
  };
  const target = (url: string | URL): string => {
    const next = new URL(String(url), location.href);
    for (const rig of rigs) {
      if (!rig.config.server) continue;
      const to = new URL(rig.config.server);
      next.host = to.host;
    }
    next.protocol = next.protocol === "https:" || next.protocol === "wss:" ? "wss:" : "ws:";
    return next.toString();
  };
  /** Runs `text` through each rig's change from `at` on and hands what is left to `deliver`. */
  const through = (pipes: ((text: string) => string | readonly string[] | null)[], at: number, text: string, deliver: (text: string) => void): void => {
    if (at === pipes.length) return deliver(text);
    const out = pipes[at]!(text);
    if (out === null) return;
    for (const one of typeof out === "string" ? [out] : out) through(pipes, at + 1, one, deliver);
  };
  /**
   * server/hello-lists.ts `firstCut` to one whole hello. It asks the server for the whole lists, holds what comes meanwhile, and hands on one
   * hello with the whole lists and no `rest` or `parts`, then the held messages in their order, so the page never asks for the lists.
   */
  const wholeHello = (toServer: (text: string) => void) => {
    let held: { hello: Json; cutParts: number; lists?: Json; parts: number; jobs: unknown[]; conversations: unknown[]; queue: string[] } | undefined;
    return (text: string): string | readonly string[] | null => {
      if (!held) {
        if (!text.startsWith('{"type":"hello"')) return text;
        const hello = JSON.parse(text) as Json;
        if (!hello.rest) return text;
        held = { hello, cutParts: (hello.parts as number | undefined) ?? 0, parts: 0, jobs: [], conversations: [], queue: [] };
        toServer(JSON.stringify({ type: "lists" }));
        return null;
      }
      const type = kind(text);
      if (type === "list_part" && !held.lists && held.cutParts > 0) {
        held.cutParts -= 1;
        return null;
      }
      if (type === "lists" || (type === "list_part" && held.lists)) {
        const part = JSON.parse(text) as Json;
        const lists = type === "lists" ? part : held.lists!;
        held.lists = lists;
        held.parts = type === "lists" ? ((part.parts as number | undefined) ?? 0) : held.parts - 1;
        held.jobs.push(...(part.jobs as unknown[]));
        held.conversations.push(...(part.conversations as unknown[]));
        if (held.parts > 0) return null;
        const { rest: _rest, parts: _parts, ...head } = held.hello;
        const whole = { ...head, jobs: held.jobs, conversations: held.conversations, times: lists.times };
        const out = [JSON.stringify(whole), ...held.queue];
        held = undefined;
        return out;
      }
      held.queue.push(text);
      return null;
    };
  };

  /** A try the spec shut: it never opens, and the page drops it at the try's end and tries again. */
  class Shut extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSING = 2;
    readonly CLOSED = 3;
    readyState = 0;
    bufferedAmount = 0;
    extensions = "";
    protocol = "";
    binaryType: BinaryType = "blob";
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    constructor(readonly url: string) {
      super();
    }
    send(): void {
      throw new DOMException("the socket is not open", "InvalidStateError");
    }
    close(): void {
      this.readyState = 3;
    }
  }

  class Wrapped extends Native {
    private pageOpen: ((this: WebSocket, event: Event) => unknown) | null = null;
    private live = false;
    private handles: RigSocket[] = [];
    private ids: string[] = [];
    private ended = false;
    private toPagePipes: ((text: string) => string | readonly string[] | null)[] = [];
    private toServerPipes: ((text: string) => string | readonly string[] | null)[] = [];

    constructor(url: string | URL, protocols?: string | string[]) {
      if (!isLive(url)) {
        super(url, protocols);
        return;
      }
      const to = target(url);
      const indexes = rigs.map(nextIndex);
      if (rigs.some(rig => rig.vars.shut === true)) {
        rigs.forEach((rig, at) => rig.tell("try", `${load}:${indexes[at]}`, indexes[at], to));
        return new Shut(to) as unknown as Wrapped;
      }
      super(to, protocols);
      this.live = true;
      const ours = new WeakSet<Event>();
      const toPage = (text: string) => {
        if (this.ended) return;
        const event = new MessageEvent("message", { data: text });
        ours.add(event);
        this.dispatchEvent(event);
      };
      const toServer = (text: string) => {
        if (this.readyState === Native.OPEN) nativeSend.call(this, text);
      };
      rigs.forEach((rig, at) => {
        const id = `${load}:${indexes[at]}`;
        const handle: RigSocket = { index: indexes[at]!, url: to, state: {}, vars: rig.vars, toPage, toServer, close: code => this.end(code ?? 1000) };
        this.handles.push(handle);
        this.ids.push(id);
        win.__fakeLive![rig.config.rig]!.set(id, handle);
        rig.tell("try", id, handle.index, to);
      });
      this.toPagePipes = rigs.flatMap((rig, at) => {
        const handle = this.handles[at]!;
        const pipes: ((text: string) => string | readonly string[] | null)[] = [];
        if (rig.config.hello) {
          let first = true;
          pipes.push(text => {
            if (!first || kind(text) !== "hello") return text;
            first = false;
            return null;
          });
        }
        if (rig.config.whole) pipes.push(wholeHello(toServer));
        const change = rig.fromServer;
        if (change) pipes.push(text => change(text, handle, rig.arg));
        return pipes;
      });
      this.toServerPipes = rigs.flatMap((rig, at) => (rig.fromPage ? [(text: string) => rig.fromPage!(text, this.handles[at]!, rig.arg)] : []));
      this.addEventListener("message", event => {
        if (ours.has(event)) return;
        event.stopImmediatePropagation();
        const text = String(event.data);
        const type = kind(text);
        if (type === "pong") return toPage(text);
        rigs.forEach((rig, at) => rig.tell("heard", this.ids[at], 0, text));
        through(this.toPagePipes, 0, text, toPage);
      });
      this.addEventListener("close", event => {
        if (!ours.has(event) && this.ended) event.stopImmediatePropagation();
        if (!ours.has(event) && !this.ended) rigs.forEach((rig, at) => rig.tell("closed", this.ids[at], 0, String(event.code)));
      });
      onopen.set!.call(this, (event: Event) => {
        rigs.forEach((rig, at) => rig.tell("open", this.ids[at], 0, ""));
        this.pageOpen?.call(this, event);
        for (const rig of rigs) if (rig.config.hello) toPage(rig.config.hello);
      });
      this.endWith = (code: number) => {
        const event = new CloseEvent("close", { code, wasClean: code !== 1006 });
        ours.add(event);
        rigs.forEach((rig, at) => rig.tell("closed", this.ids[at], 0, String(code)));
        this.ended = true;
        nativeClose.call(this);
        this.dispatchEvent(event);
      };
    }

    private endWith: (code: number) => void = () => undefined;

    /** Ends the socket for the page with `code`, closes the real one, and keeps the real close from reaching the page. */
    end(code: number): void {
      if (!this.ended) this.endWith(code);
    }

    get onopen() {
      return this.live ? this.pageOpen : (onopen.get!.call(this) as typeof this.pageOpen);
    }
    set onopen(listener) {
      if (this.live) this.pageOpen = listener;
      else onopen.set!.call(this, listener);
    }

    send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
      if (!this.live || typeof data !== "string") return nativeSend.call(this, data);
      if (kind(data) === "ping") return nativeSend.call(this, data);
      rigs.forEach((rig, at) => rig.tell("sent", this.ids[at], 0, data));
      through(this.toServerPipes, 0, data, text => nativeSend.call(this, text));
    }
  }
  window.WebSocket = Wrapped;
}
