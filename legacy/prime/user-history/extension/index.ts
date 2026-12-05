import { appendFile, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "prime-agent";
import { getAgentDir } from "../src/prime-values.ts";
import { agentLines } from "../src/chat-agents.ts";
import { agentOpsViaService, applyAgentOps } from "../src/agent-board.ts";
import { BRIEF_CORRECTIONS, CHAT_BRIEF, CHAT_BRIEF_ENTRY, type ChatJobOf, createdRootChat, JOB_REPLY_TOOL, jobOf, jobReplyGuideline, PERSONA_TOOL, personaGuideline, pinnedBrief, pinnedToolLines, skillBody, TOOL_LINES_ENTRY, WRITING_SKILL, writingGuideline } from "../src/chat-brief.ts";
import { CHAT_BOARD_TOOL, CHAT_FLAG, CHAT_JOB_ENTRY, CHAT_MODE_ENTRY, DUTY_JOB_ENTRY, OWNER_THREAD_FLAG, chatModeAt, chatShellNote, createSessionNames, hasChatMarker, TELL_OWNER_DESCRIPTION, TELL_OWNER_PARAMETERS,
  askedTodos, type TellInput, type TellTurn, topSession, storedJobChat, withChatTool, withMessageIds, withWakeNotes } from "../src/chat-guard.ts";
import { historyMessages } from "../src/session-tail.ts";
import { registerPrintedRoots } from "../src/chat-sources.ts";
import { liveGuard } from "../src/chat-guard-live.ts";
import { chatService, hostJobRegistry, remoteChatService, serviceCall } from "../src/chat-host.ts";
import { TELL_OWNER_TOOL } from "../src/shared/chat-feed.ts";
import { BOARD_OP_NAMES, boardRevLine, PLAN_STATUSES, renderOpenPlan } from "../src/shared/chat-board.ts";
import { ImageFitter } from "../src/context-images.ts";
import { shortNotices } from "../src/prime-notices.ts";
import { childSessionFile, parkStopNotice, parkStopText, poolPark, readFileSlotPark, readPoolQueue } from "../src/slot-park.ts";
import { childCancels, childEndId, type JobCancel, JOB_CANCELS_FILE, noticeOfCancel, parseJobCancels, stampOf, withCancelledNotices } from "../src/job-cancels.ts";
import { chatCheckIn, checkInLine, checkInSettings, parseChatCheckIn } from "../src/checkin-settings.ts";
import { planHasOpenStep } from "../src/checkin-steps.ts";
import { CLEAN_ROOM_CHATS_FILE, CLEAN_ROOM_CORRECTIONS_FILE, CORRECTION_TOOL, CorrectionLedger, correctionResult, ENFORCEMENTS, type Ledger, parseCorrectionCall } from "../src/chat-corrections.ts";
import { IdIndex } from "../src/id-index.ts";
import { trialHarnessDir, withTrialHarness } from "../src/trial-harness.ts";
import { CORRECTION_CHECKPOINT, deliverCorrections } from "../src/correction-delivery.ts";
import { CONTEXT_PIN, followFiles, withPinnedFiles } from "../src/context-pin.ts";
import { PARENT_LABEL_ENTRY, storedParentLabel, withParentLabel } from "../src/parent-label.ts";
import { withMessageCheck } from "../src/message-limit-check.ts";
import { movedReason, movedTo } from "../src/moved-copy.ts";
import { endLoadWait, loadWaitNote } from "../src/load-wait.ts";
import { recordPrompt, savedCapture } from "../src/prompt-capture.ts";
import { PROMPT_BREAKS_LOG, promptBreak, promptShape, type PromptShape } from "../src/prompt-breaks.ts";
import { shortCache, withShortCache } from "../src/cache-ttl.ts";
import { withSessionLinesLast } from "../src/session-lines.ts";
import { onUpstreamPi } from "../src/pi-runtime.ts";
import { SHARED_LEDGER_REFUSAL, sharedDataDir, sharedLedgerOnly } from "../src/shared-data-dir.ts";
import { REQUIREMENT_STATUSES, type ChatAgent, type ThreadMessage } from "../src/shared/types.ts";
import { registerSearchHistory } from "./search-history.ts";

export default function historyExtension(pi: ExtensionAPI): void {
  registerSearchHistory(pi);
  // On upstream Pi the harness digests come from pi-harness, which keeps every digest past a compaction (src/correction-delivery.ts).
  const piHarness = onUpstreamPi(pi);
  const images = new ImageFitter(undefined, undefined, line => {
    void appendFile(join(getAgentDir(), "logs", "context-images.log"), `${new Date().toISOString()} ${line}\n`).catch(() => {});
  });
  pi.on("context", async (event, ctx) => {
    const short = shortNotices(event.messages);
    let cancelled: typeof short;
    try { cancelled = await cancelledNotices(short ?? event.messages, ctx.sessionManager.getSessionId()); } catch { /* notices as Prime wrote them */ }
    let parked: typeof short;
    try { parked = await parkedNotices(cancelled ?? short ?? event.messages, ctx.sessionManager.getSessionFile()); } catch { /* notices as Prime wrote them */ }
    const changed = parked ?? cancelled ?? short;
    const messages = await images.messages(changed ?? event.messages) ?? changed;
    return messages ? { messages } : undefined;
  });
  // The cancel each child-end notice belongs to, looked up once per notice (by session, child id and time), so a chat whose chat host is another box asks
  // it only for a notice it has not seen. The service writes a cancel before it aborts or kills the job, so the first look already finds it.
  const noticeCancels = new Map<string, JobCancel | null>();
  const cancelledNotices = async <T>(messages: readonly T[], parent: string): Promise<T[] | undefined> => {
    const unseen = messages.some(message => { const child = childEndId(message); return child !== null && !noticeCancels.has(`${parent}/${child}@${stampOf(message)}`); });
    if (unseen) {
      const service = await remoteChatService();
      const cancels = parseJobCancels(service ? await serviceCall<unknown>(service, "api/agent/job-cancels") : await readFile(join(dataDir(), JOB_CANCELS_FILE), "utf8").then(JSON.parse, () => ({})));
      const byChild = childCancels(parent, cancels);
      for (const message of messages) {
        const child = childEndId(message);
        if (child === null) continue;
        const cancel = byChild.get(child);
        noticeCancels.set(`${parent}/${child}@${stampOf(message)}`, cancel && noticeOfCancel(stampOf(message), cancel) ? cancel : null);
      }
    }
    return withCancelledNotices(messages, (child, at) => noticeCancels.get(`${parent}/${child}@${at}`) ?? undefined);
  };
  // Prime's "[child-exited: cancelled ...] Stopped while its turn waited for a provider credential" is a child the idle unload stopped while it
  // waited for a pi-pool slot (src/slot-park.ts). Each such notice is worded once, from the child's file when the notice first came, so the
  // cached prompt prefix stays the same: still waiting with its place, its park dropped by Prime's wake, or run again since.
  const parkTexts = new Map<string, string>();
  const parkedNotices = async <T>(messages: readonly T[], parentFile: string | undefined): Promise<T[] | undefined> => {
    if (!parentFile) return undefined;
    let changed = false;
    const out: T[] = [];
    for (const message of messages) {
      const stop = parkStopNotice(message);
      if (!stop) { out.push(message); continue; }
      const key = `${parentFile}/${stop.child}@${stampOf(message)}`;
      let text = parkTexts.get(key);
      if (text === undefined) {
        const file = await childSessionFile(parentFile, stop.child, getAgentDir());
        const read = file ? await readFileSlotPark(file) : { complete: true };
        const park = file ? poolPark(read.park, basename(file, ".jsonl"), Date.now(), await readPoolQueue()) : null;
        text = parkStopText(stop.name, { park, ...read.dropped !== undefined ? { dropped: read.dropped } : {} });
        parkTexts.set(key, text);
      }
      changed = true;
      out.push({ ...message, content: text });
    }
    return changed ? out : undefined;
  };
  pi.registerFlag(CHAT_FLAG, { description: "Create this session as a browser chat (the chat server sets it; the session entry chat_mode is the durable mark)", type: "boolean" });
  pi.registerFlag(OWNER_THREAD_FLAG, { description: "A thread the owner started with his first message (the chat server sets it), so no job registry lookup", type: "boolean" });
  // The chat brief lives in the board tool's promptGuidelines: when the tool is active the base system prompt carries the bullets, so agent-message
  // wakes and heartbeat turns (which skip before_agent_start) read it too. A chat registers it again at session_start with the brief it pinned
  // (pinnedBrief), so a reload onto an edited brief keeps its cached prompt. The board file is the one the chat server shows and the owner edits.
  // tell_owner below is active with it (CHAT_TOOLS).
  let boardBrief: readonly string[] = CHAT_BRIEF;
  const boardTool = (brief: readonly string[]) => { boardBrief = brief; pi.registerTool({
    name: CHAT_BOARD_TOOL,
    label: "Chat board",
    description: "Read or change this chat's board: plan and owner todos. No ops returns the open checklist with ids; ops return their " +
      "summaries. The board skill's SKILL.md explains each op and field.",
    promptGuidelines: [...brief],
    parameters: {
      type: "object",
      properties: {
        ops: {
          type: "array",
          description: `Applied in order, all or none. Fields: id (an item's; plan_add takes none, the board picks it), ref (a plan_add's name that later ops of this call give as parent), parent, text, status (${PLAN_STATUSES.join("|")}), job, sessionId, note, waitUntil, ` +
            `waitFor, done (a todo's true or false; a step's evidence goes in note), step, choices, items, go ("needed"), kind ("build"), requirements [{text,status (${REQUIREMENT_STATUSES.join("|")}),evidence,` +
            "note}], target {metric,target,unit,current,measuredAt,source,cadence,direction (\"up\" higher is better, \"down\" lower is better; left out, the board stores the one its numbers show)}, duty (\"<dutyId>/<key>\", the duty number a step fixes), " +
            "links [{label,target}]; null clears a field.",
          items: {
            type: "object",
            properties: { op: { type: "string", description: BOARD_OP_NAMES.join("|") } },
            required: ["op"],
          },
        },
        check_in: { type: "object", description: "pause (\"1h\", \"tomorrow\", null resumes) and/or every_minutes (a whole number of minutes; leave it out to keep the board's default, and the owner sets another on his page)." },
      },
    },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const input = params as { ops?: unknown; check_in?: unknown };
      const raw = input.ops ?? [];
      const writes = Array.isArray(raw) && raw.length > 0;
      const change = input.check_in === undefined ? undefined : parseChatCheckIn(input.check_in);
      const sessionId = ctx.sessionManager.getSessionId();
      // The live chat service runs the gates for a write (agentOpsViaService), so this session's loaded copy judges only while no service answers.
      // On a box whose chat host is another box, reads and check-in changes go there too, since its files are the only live ones (src/chat-host.ts).
      const service = await chatService(dataDir());
      const remote = service?.remote ? service : null;
      const { board, summaries } = (writes || remote ? await agentOpsViaService(dataDir(), sessionId, raw, signal) : null) ?? await applyAgentOps(dataDir(), sessionId, raw);
      const now = Date.now();
      let changed: string[];
      let checkIn: string;
      if (remote) {
        const answer = await serviceCall<{ changed: string[]; line: string }>(remote, "api/agent/check-in", { chat: sessionId, ...(change ? { change: input.check_in } : {}) });
        changed = answer?.changed ?? [];
        checkIn = answer?.line ?? "";
      } else {
        const settings = checkInSettings(join(dataDir(), "check-in-settings.json"));
        changed = change ? [await chatCheckIn(settings, sessionId, change, now)] : [];
        checkIn = checkInLine(await settings.get(sessionId), now, planHasOpenStep(board));
      }
      if (writes && board) return { content: [{ type: "text", text: [...changed, ...summaries, boardRevLine(board)].join("\n") }], details: undefined };
      const agents = agentLines(await chatAgentsOf(sessionId), now);
      return { content: [{ type: "text", text: [...changed, renderOpenPlan(board, sessionId, checkIn), ...agents].join("\n") }], details: undefined };
    },
  }); };
  boardTool(CHAT_BRIEF);
  // A chat pins the brief its system prompt carries at its first start and after each compaction, when the prompt is rewritten anyway; a
  // reload in between keeps the pinned one, and the chat server's [brief] notice tells it what changed.
  const pinBrief = () => pi.appendEntry(CHAT_BRIEF_ENTRY, { lines: [...CHAT_BRIEF] });
  // The feed shows each call's text as its own bubble on any turn. On a wake-up it is the only text the owner sees; on an owner turn that calls
  // it, the chat's own text folds into notes. It refuses empty text and holds a call on a turn the owner did not start that names no case (c117).
  pi.registerTool({
    name: TELL_OWNER_TOOL,
    label: "Tell the owner",
    description: TELL_OWNER_DESCRIPTION,
    parameters: TELL_OWNER_PARAMETERS,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const guard = await liveGuard(getAgentDir());
      let turn: TellTurn = { owner: true, ownerIds: new Set() };
      try { turn = guard.tellTurn(historyMessages(ctx.sessionManager.getBranch()) as ThreadMessage[]); } catch { /* read as an owner turn, so nothing is held */ }
      const asked = guard.askedTodos ?? askedTodos;
      if (!turn.owner) try {
        const sessionId = ctx.sessionManager.getSessionId();
        const service = await chatService(dataDir());
        const asks = (params as TellInput).why === "decision" || (params as TellInput).why === "blocker";
        const { board, others, othersSent } = (service?.remote ? await agentOpsViaService(dataDir(), sessionId, [], _signal, asks) : null) ?? await applyAgentOps(dataDir(), sessionId, [], asks);
        if (board) turn = { ...turn, asked: asked(board.todos, turn.startedAt), plan: board.plan };
        if (others) turn = { ...turn, others };
        if (othersSent) turn = { ...turn, othersSent };
      } catch { /* no board read, so no todo holds the message */ }
      const result = guard.tellOwner(params as TellInput, turn);
      if (result.kind === "refused") throw new Error(result.text);
      // A c124 check that only advises on his own turn sends the message and puts its advice below the answer (chat-guard.ts `toldOwner`).
      return { content: [{ type: "text", text: result.note ? `${result.text}\n\n${result.note}` : result.text }], details: undefined };
    },
  });
  // Same directory as the chat server: the agent-chat-data-dir flag, else AGENT_CHAT_DATA_DIR, else <agentDir>/browser-chat. pi-host beside
  // Prime sets AGENT_CHAT_DATA_DIR to the :5183 canary's data dir, so its sessions' boards and prompts stay out of the live chat's.
  const dataDir = () => {
    const flag = pi.getFlag("agent-chat-data-dir");
    return typeof flag === "string" && flag ? resolve(flag) : process.env.AGENT_CHAT_DATA_DIR ? resolve(process.env.AGENT_CHAT_DATA_DIR) : join(getAgentDir(), "browser-chat");
  };
  // Each session's last provider payload for the Prompt view (src/prompt-capture.ts). No other extension hooks this event and user-history
  // loads last, so this is the request as sent. The JSON is built here; the file write runs after the request leaves.
  // A subagent's requests carry the parent name its first load saw (src/parent-label.ts). This hook runs before every request, wakes included.
  let parentLabel: string | null | undefined;
  // The previous request's cache prefix, so a request that changes an earlier message writes one line to logs/prompt-breaks.jsonl.
  let lastShape: PromptShape | null = null;
  pi.on("before_provider_request", (event, ctx) => {
    let payload = event.payload;
    if (depthOf(ctx.sessionManager.getHeader()) > 0) try {
      parentLabel ??= storedParentLabel(ctx.sessionManager.getEntries());
      const { record, payload: labelled } = withParentLabel(payload, parentLabel);
      if (record) { pi.appendEntry(PARENT_LABEL_ENTRY, { label: record }); parentLabel = record; }
      if (labelled) payload = labelled;
    } catch { /* the payload as Prime built it */ }
    if (!piHarness) try {
      const pinned = withPinnedFiles(payload, ctx.sessionManager.getBranch());
      if (pinned) payload = pinned;
    } catch { /* the files as Prime read them */ }
    if (fiveMinuteCache && !piHarness) try {
      const short = withShortCache(payload);
      if (short) payload = short;
    } catch { /* the TTL Prime set */ }
    try {
      const shared = withSessionLinesLast(payload, ctx.sessionManager.getSessionId());
      if (shared) payload = shared;
    } catch { /* the system prompt in Prime's order */ }
    try {
      const shape = promptShape(payload, Date.now());
      // The first request after a reload or a worker start, when Prime rebuilds the prompt, compares with the request the capture saved.
      const reloaded = lastShape === null;
      const saved = reloaded ? savedCapture(dataDir(), ctx.sessionManager.getSessionId()) : null;
      const previous = lastShape ?? (saved ? promptShape(saved.payload, Date.parse(saved.capturedAt)) : null);
      const broke = shape && previous ? promptBreak(ctx.sessionManager.getSessionId(), previous, shape, reloaded) : null;
      if (shape) lastShape = shape;
      if (broke) void appendFile(join(getAgentDir(), "logs", PROMPT_BREAKS_LOG), `${JSON.stringify(broke)}\n`).catch(() => {});
    } catch { /* no break check this call */ }
    try {
      void recordPrompt(dataDir(), { capturedAt: new Date().toISOString(), sessionId: ctx.sessionManager.getSessionId(),
        sessionFile: ctx.sessionManager.getSessionFile() ?? null, provider: ctx.model?.provider ?? "", model: ctx.model?.id ?? "", payload });
    } catch { /* no capture this call */ }
    return payload === event.payload ? undefined : payload;
  });
  // The chat server computes the agents list (subagents, roots, step owners, message partners) and serves it under its capability URL
  // (chatService). No server, no section.
  const chatAgentsOf = async (sessionId: string): Promise<ChatAgent[]> => {
    try {
      const service = await chatService(dataDir());
      if (!service) return [];
      const response = await fetch(`${service.base}api/threads/${encodeURIComponent(sessionId)}/agents`, { signal: AbortSignal.timeout(3000) });
      if (!response.ok) return [];
      const body = await response.json() as { agents?: unknown };
      return Array.isArray(body.agents) ? body.agents as ChatAgent[] : [];
    } catch { return []; }
  };
  const jobs = () => hostJobRegistry(dataDir());
  const corrections = () => new CorrectionLedger(sharedDataDir(dataDir()));
  // The chat host's ledger, read at most once a minute: the context hook runs before every model request, and the box is 0.2 s away from the Mac.
  let remoteLedger: { at: number; ledger: Ledger | null } | null = null;
  const readLedger = async (): Promise<Ledger | null> => {
    const service = await remoteChatService();
    if (!service) return await corrections().read();
    if (!remoteLedger || Date.now() - remoteLedger.at > 60_000) remoteLedger = { at: Date.now(), ledger: await serviceCall<Ledger>(service, "api/agent/corrections") };
    return remoteLedger.ledger;
  };
  pi.on("context", async (event, ctx) => {
    // The Project Context and skills list stay as the context began, and a changed file arrives as its changed lines (src/context-pin.ts).
    // Every session follows its files, also a root outside any chat: from 11-30 13:06Z to 12-01 19:35Z, 24 calls of such roots and their
    // subagents rewrote 6.8M cache tokens because a worker start rebuilt their prompt after an AGENTS.md or skill edit, while chats had 2.
    let files: { text: string; after: string | null }[] = [];
    if (!piHarness) try {
      files = followFiles({ branch: ctx.sessionManager.getBranch(), system: ctx.getSystemPrompt(), append: data => pi.appendEntry(CONTEXT_PIN, data) });
    } catch { /* the prompt as Prime built it */ }
    const underChats = marked || job !== null || underChat;
    if (!underChats && !files.length) return undefined;
    let messages = event.messages;
    if (marked) try { messages = withMessageIds(messages) ?? messages; } catch { /* no ids */ }
    if (marked) try { messages = withWakeNotes(messages) ?? messages; } catch { /* no wake notes */ }
    let ledger: Ledger | null = null;
    if (underChats) try { ledger = await readLedger(); } catch { /* no ledger */ }
    messages = deliverCorrections({ messages, branch: ctx.sessionManager.getBranch(), ledger, job: underChats && !marked, brief: BRIEF_CORRECTIONS,
      append: data => pi.appendEntry(CORRECTION_CHECKPOINT, data), digests: piHarness ? "pi-harness" : "prime", extra: files });
    return { messages };
  });
  // correction_add exists only in a chat: registered at the chat's session_start, so jobs and other sessions never see it.
  let correctionTool = false;
  const registerCorrectionTool = () => {
    if (correctionTool) return;
    correctionTool = true;
    pi.registerTool({
      name: CORRECTION_TOOL,
      label: "Record an owner correction",
      description: "Record an owner correction of how chats work in the turn he gives it; with id, record its fix or retire it. Fields: the " +
        "board skill's references/corrections.md.",
      parameters: {
        type: "object",
        properties: {
          words: { type: "string", description: "His words, verbatim." }, rule: { type: "string" },
          theme: { type: "string", description: "3 to 6 key words. Add the word post when the rule is about what an agent writes to the owner or when, so every comm thread reads it." },
          enforcedBy: { type: "string", enum: [...ENFORCEMENTS] }, ref: { type: "string" }, id: { type: "string" },
          status: { type: "string", enum: ["active", "retired"] }, handoff: { type: "object" }, notRepeatOf: { type: "string" }, mergeInto: { type: "string" },
        },
      },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const call = parseCorrectionCall(params);
        const chat = { id: ctx.sessionManager.getSessionId(), name: ctx.sessionManager.getSessionName()?.trim() ?? "" };
        const service = await remoteChatService();
        if (service) {
          const answer = await serviceCall<{ text: string }>(service, "api/agent/corrections", { call: params, chat });
          remoteLedger = null;
          return { content: [{ type: "text", text: answer?.text ?? "The chat host has no corrections route yet." }], details: undefined };
        }
        if (sharedLedgerOnly(dataDir())) return { content: [{ type: "text", text: SHARED_LEDGER_REFUSAL }], details: undefined };
        // A clean-room chat's owner messages are the script's, so its corrections go to a scratch ledger no other chat reads.
        const cleanRoom = await new IdIndex(join(dataDir(), CLEAN_ROOM_CHATS_FILE), "Clean-room chat index").ids().then(ids => ids.includes(chat.id), () => false);
        const ledger = cleanRoom ? new CorrectionLedger(dataDir(), CLEAN_ROOM_CORRECTIONS_FILE) : corrections();
        return { content: [{ type: "text", text: correctionResult(await ledger.apply(call, chat)) }], details: undefined };
      },
    });
  };
  // The marker is written once, at the first session_start of a flagged root, and read back on every later start. Children (depth > 0) inherit
  // the flag and the active tool list through the runtime config, so they drop the tool. Any error fails open.
  let marked = false;
  // A job of a chat (a direct subagent, or a root the chat started with rlm.create_session) gets job_reply, whose guidelines put "how to
  // report" in its base prompt even when the chat's brief left it out. A root's name may land after session_start, so its first prompt looks
  // again. Any error fails open: no tool.
  let job: ChatJobOf | null = null;
  let rootLooked = false;
  // A duty job, registered by its session id: the roots it starts with rlm.create_session are its chat's jobs (`createdRootChat`).
  let dutyJob = false;
  // A subagent at any depth whose top session is a chat or a root a chat started: it reads the corrections ledger like a job.
  let underChat = false;
  // Set by findJob before the first request: this session's breakpoints go out with the 5 min TTL (src/cache-ttl.ts).
  let fiveMinuteCache = false;
  /** The session id of the chat a root this session creates is filed under: the chat's own, or for a duty job the one its own entry holds. */
  const rootChatId = async (ctx: ExtensionContext): Promise<string | undefined> =>
    marked ? ctx.sessionManager.getSessionId() : dutyJob ? await jobs().chatIdOf(ctx.sessionManager.getSessionId()).catch(() => undefined) : undefined;
  const findJob = async (ctx: ExtensionContext): Promise<void> => {
    if (job) return;
    const header = ctx.sessionManager.getHeader();
    const depth = depthOf(header);
    if (depth === 0 && pi.getFlag(OWNER_THREAD_FLAG) === true) return;
    const top = depth > 0 && header?.parentSession ? await topSession(header.parentSession) : null;
    const topDuty = top !== null && !top.chat && (top.duty === true || await jobs().chatOf(top.id) !== undefined);
    if (top) underChat = top.chat || topDuty || (top.name !== "" && await jobs().chatOf(top.name) !== undefined);
    const parentChat = depth === 1 && top?.chat ? top.name : null;
    const root = depth === 0 && !marked;
    const name = root ? ctx.sessionManager.getSessionName()?.trim() : undefined;
    // A duty job is registered by its session id (src/chat-duty-job.ts), a create_session root by its name.
    const byId = root ? await jobs().chatOf(ctx.sessionManager.getSessionId()) : undefined;
    const entries = ctx.sessionManager.getEntries();
    const stored = root ? storedJobChat(entries) : undefined;
    const looked = byId ?? (root && name ? await jobs().chatOf(name) : undefined);
    // A root the registry no longer holds, such as a duty job its next run unregistered, keeps the chat its own file recorded.
    const registered = looked ?? stored;
    job = jobOf({ depth, marked, parentChat, registered });
    const dutyMarked = depth === 0 && entries.some(entry => entry.type === "custom" && entry.customType === DUTY_JOB_ENTRY);
    dutyJob = job !== null && (byId !== undefined || (looked === undefined && dutyMarked));
    if (job?.root && looked !== undefined && looked !== stored) pi.appendEntry(CHAT_JOB_ENTRY, { chat: looked });
    if (dutyJob && !dutyMarked) pi.appendEntry(DUTY_JOB_ENTRY, { v: 1 });
    fiveMinuteCache = shortCache({ depth, dutyJob: dutyJob || dutyMarked, top: top === null ? null : top.chat ? "chat" : topDuty ? "duty" : "other" });
    if (!job) return;
    const ofJob = job;
    const session = ctx.sessionManager.getSessionId();
    jobLines = () => jobReplyGuideline(ofJob, session);
    registerJobReply(pinnedLines(ctx.sessionManager.getBranch(), JOB_REPLY_TOOL, jobLines));
  };
  // job_reply and poteto_mode register with the lines their session pinned since its last compaction (TOOL_LINES_ENTRY), else with the lines
  // this load builds, which it pins. A later load then sends the same system prompt even when the code or the skill files changed.
  const pinnedLines = (branch: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>, tool: string, fresh: () => string[]): string[] => {
    const pinned = pinnedToolLines(branch, tool);
    if (pinned) return pinned;
    const lines = fresh();
    if (lines.length) pi.appendEntry(TOOL_LINES_ENTRY, { tool, lines });
    return lines;
  };
  let jobLines: (() => string[]) | null = null;
  const registerJobReply = (guideline: string[]): void => pi.registerTool({
    name: JOB_REPLY_TOOL,
    label: "Report to the chat",
    description: "Shows how this job reports to its chat.",
    promptGuidelines: guideline,
    parameters: { type: "object", properties: {} },
    async execute() { return { content: [{ type: "text", text: guideline.join("\n") }], details: undefined }; },
  });
  // A chat, each job of it and every subagent under them work in poteto-mode and write to the unslop skill: one tool whose guidelines are the
  // poteto-mode line and the skill's full text, the last of the base prompt's Additional Guidance. Any error fails open.
  let persona = false;
  const personaLines = (): string[] => {
    const line = personaGuideline(join(getAgentDir(), "skills", "poteto-mode", "SKILL.md"));
    const skill = join(getAgentDir(), "skills", WRITING_SKILL, "SKILL.md");
    const body = skillBody(skill);
    return [line, body && writingGuideline(skill, body)].filter((text): text is string => !!text);
  };
  const personaTool = (lines: string[]): void => {
    if (lines.length) pi.registerTool({
      name: PERSONA_TOOL,
      label: "poteto-mode",
      description: "Shows the skill this session works in.",
      promptGuidelines: lines,
      parameters: { type: "object", properties: {} },
      async execute() { return { content: [{ type: "text", text: lines[0]! }], details: undefined }; },
    });
  };
  const registerPersona = (ctx: ExtensionContext): void => {
    if (persona) return;
    persona = true;
    personaTool(pinnedLines(ctx.sessionManager.getBranch(), PERSONA_TOOL, personaLines));
  };
  let moved: string | null = null;
  pi.on("session_start", async (_event, ctx) => {
    try { moved = movedTo(getAgentDir(), ctx.sessionManager.getSessionFile()); } catch { moved = null; }
    try {
      const depth = depthOf(ctx.sessionManager.getHeader());
      marked = depth === 0 && hasChatMarker(ctx.sessionManager.getEntries());
      const mode = chatModeAt({ depth, flagged: pi.getFlag(CHAT_FLAG) === true, marked });
      if (mode.mark) { pi.appendEntry(CHAT_MODE_ENTRY, { v: 1 }); marked = true; }
      const tools = withChatTool(pi.getActiveTools(), mode.active);
      if (tools) pi.setActiveTools(tools);
    } catch { marked = false; }
    if (marked) {
      registerCorrectionTool();
      try {
        const pinned = pinnedBrief(ctx.sessionManager.getBranch());
        if (!pinned) pinBrief();
        const brief = pinned ?? CHAT_BRIEF;
        if (brief.join("\n") !== boardBrief.join("\n")) boardTool(brief);
      } catch { /* the loaded brief */ }
    }
    await findJob(ctx).catch(() => {});
    if (marked || job || underChat) try { registerPersona(ctx); } catch { /* no line */ }
  });
  // A compaction rewrites the prompt anyway, so the brief and the tool lines are pinned again from this load's code and files.
  pi.on("session_compact", () => {
    if (marked) try { pinBrief(); boardTool(CHAT_BRIEF); } catch { /* the pinned brief until the next start */ }
    if (jobLines) try { const lines = jobLines(); pi.appendEntry(TOOL_LINES_ENTRY, { tool: JOB_REPLY_TOOL, lines }); registerJobReply(lines); } catch { /* the pinned lines */ }
    if (persona) try { const lines = personaLines(); if (lines.length) pi.appendEntry(TOOL_LINES_ENTRY, { tool: PERSONA_TOOL, lines }); personaTool(lines); } catch { /* the pinned lines */ }
  });
  // A root whose name lands after session_start registers job_reply and poteto_mode here. Prime rebuilds the base prompt with their guidelines
  // when they register and sends that base, so this hook returns nothing: on 10-23 an appended copy of the two lines made each such job's
  // first turn differ from its second, which wrote its whole prompt cache again (106 of 702 job prompts captured on us-metal02 held the copy).
  pi.on("before_agent_start", async (_event, ctx) => {
    if (job || rootLooked || marked || depthOf(ctx.sessionManager.getHeader()) !== 0) return undefined;
    rootLooked = true;
    await findJob(ctx).catch(() => {});
    if (job) try { registerPersona(ctx); } catch { /* no line */ }
    return undefined;
  });
  // A session of a clean-room trial chat (the chat, a job filed under it, or a subagent below either) keeps its global harness writes in the
  // trial's own store (src/trial-harness.ts). The top session is read once; the root's own name and the job registry again at each cell until
  // a trial store is found. The trial chat and its fixtures are threads with a first message (OWNER_THREAD_FLAG), so they skip the registry and
  // match by id, or in their first seconds, before setup knows the id, by the name setup filed before their create.
  let trialTop: Promise<{ id: string; name: string; at: number } | null> | null = null;
  let trialStore: string | undefined;
  const trialStoreOf = async (ctx: ExtensionContext): Promise<string | undefined> => {
    if (trialStore) return trialStore;
    trialStore = await trialHarnessDir(dataDir(), async () => {
      const header = ctx.sessionManager.getHeader();
      const parent = depthOf(header) > 0 && typeof header?.parentSession === "string" ? header.parentSession : undefined;
      const top = parent ? await (trialTop ??= topSession(parent))
        : { id: ctx.sessionManager.getSessionId(), name: ctx.sessionManager.getSessionName()?.trim() ?? "", at: Date.parse(String(header?.timestamp ?? "")) || 0 };
      if (!top) return [];
      if (!parent && pi.getFlag(OWNER_THREAD_FLAG) === true) return [top];
      const filed = await Promise.all([top.id, top.name].filter(Boolean).map(key => jobs().chatIdOf(key)));
      return [top, ...filed.filter((id): id is string => id !== undefined).map(id => ({ id }))];
    });
    return trialStore;
  };
  /** The soft-cap notes of each tool call: the call runs, and its result gets them (a chat's shell past look-ups, a load-wait loop). */
  const callNotes = new Map<string, string[]>();
  pi.on("tool_call", async (event, ctx) => {
    if (moved) return { block: true, reason: movedReason(moved) };
    if (event.toolName === "ipython" && typeof event.input.code === "string") {
      const store = await trialStoreOf(ctx).catch(() => undefined);
      if (store) event.input.code = withTrialHarness(event.input.code, store);
    }
    try {
      const notes = [chatShellNote({ toolName: event.toolName, input: event.input, depth: depthOf(ctx.sessionManager.getHeader()), marked }),
        marked || job || underChat ? loadWaitNote(event.toolName, event.input) : undefined].filter((note): note is string => note !== undefined);
      if (notes.length) callNotes.set(event.toolCallId, notes);
      // The result reaches the agent only when the call ends, so a load-wait call's wait ends after its first check (load-wait.ts).
      const ended = marked || job || underChat ? endLoadWait(event.toolName, event.input) : undefined;
      if (ended) Object.assign(event.input, ended);
      const rootChat = createdRootChat({ marked, self: ctx.sessionManager.getSessionName()?.trim() || ctx.sessionManager.getSessionId(), job, dutyJob });
      if (rootChat && event.toolName === "ipython" && typeof event.input.code === "string") {
        const names = createSessionNames(event.input.code);
        if (names.length) await jobs().add(names, rootChat, await rootChatId(ctx));
      }
      // A message a chat or a job of a chat sends its job gets the c47 hold note on its receipt (message-limit-check.py).
      // Every other session's kernel gets the send checks too: the 5180 SSR hang fix job, no job of a chat, read each daemon timeout as a
      // failure and sent one report 4 times on 10-16 between 05:03 and 05:44Z.
      if (event.toolName === "ipython" && typeof event.input.code === "string") {
        const code = withMessageCheck(event.input.code, marked || job || underChat ? dataDir() : null);
        if (code !== undefined) event.input.code = code;
      }
      return undefined;
    } catch { return undefined; }
  });
  // A root started with a computed name (`name=name` in a loop) has no literal for tool_call to read, so its printed handle registers it
  // (AI harness 10-14: the 15:01 check-in started skill rules land, stale tree guard land and skill rewrite land this way, so the 17:01
  // check-in read their steps as held by other threads and closed them before their runs went green).
  pi.on("tool_result", async (event, ctx) => {
    const notes = callNotes.get(event.toolCallId);
    callNotes.delete(event.toolCallId);
    try {
      const rootChat = event.toolName === "ipython" &&
        createdRootChat({ marked, self: ctx.sessionManager.getSessionName()?.trim() || ctx.sessionManager.getSessionId(), job, dutyJob });
      if (rootChat) await registerPrintedRoots(jobs(), event.content.map(part => part.type === "text" ? part.text : "").join("\n"), rootChat, await rootChatId(ctx));
    } catch { /* the literal names tool_call registered */ }
    return notes ? { content: [...event.content, ...notes.map(note => ({ type: "text" as const, text: `\n${note}` }))] } : undefined;
  });
  pi.registerFlag("agent-chat-socket", {
    description: "Native daemon socket for browser chat",
    type: "string",
  });
  pi.registerFlag("agent-chat-port", {
    description: "Fixed browser chat port (default 5182)",
    type: "string",
  });
  pi.registerFlag("agent-chat-data-dir", {
    description: "Private browser chat service directory",
    type: "string",
  });
  for (const command of ["what-did-i-say", "agent-chat"]) pi.registerCommand(command, {
    description: "Print the shared native chat URL",
    async handler(_args, ctx) {
      try {
        const socketPath = pi.getFlag("agent-chat-socket");
        const port = pi.getFlag("agent-chat-port");
        const dataDir = pi.getFlag("agent-chat-data-dir");
        const { ensureChatService } = await import("../src/chat-service.ts");
        const service = await ensureChatService({
          ...(typeof socketPath === "string" ? { socketPath } : {}),
          ...(typeof port === "string" ? { port: Number(port) } : {}),
          ...(typeof dataDir === "string" ? { dataDir } : {}),
        });
        const thread = "#" + encodeURIComponent(ctx.sessionManager.getSessionId());
        ctx.ui.notify(service.url + thread + (service.phoneUrl ? `\nPhone: ${service.phoneUrl}${thread}` : ""), "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : "Could not start agent chat.", "error");
      }
    },
  });
}

function depthOf(header: { rlmDepth?: number; parentSession?: string } | null): number {
  return header?.rlmDepth ?? (header?.parentSession ? 1 : 0);
}
