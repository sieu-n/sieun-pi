"""The wrapper around agent_message.send in the Python kernel of a chat or a job of a chat, installed by message-limit-check.ts.

agent_message.send reaches the host through rlm.host_request. This wraps host_request in rlm and in the agent_message module, which imported
its own reference. It does three things.

1. The c47 hold note. Before an "agent_message.send" request goes out, message-limit-check.ts checks a message to a job (receiver_role
   "child"): one that holds the job for another thread's go or word still goes out, and the receipt carries the note and prints it
   (steer-wait.ts), since the owner made every such limit a soft cap on 10-18. A failure to run the check sends the message with no note.
2. A daemon timeout on a send is no failure (p334). In prime-agent 0.9.8 mem.3 the supervisor waits 24 h for the target's worker
   (daemon-supervisor.ts WORKER_REQUEST_TIMEOUT_MS), and the 30 s comes from the caller: a kernel send to a session in another worker goes over
   the cross-worker link with a 30 s timeout (daemon-mode.ts sendRemoteAgentSessionMessage), and the chat service's own sends use a 30 s
   client timeout (src/chat-backend.ts). Either raises when a busy worker answers later, but the worker still queues the message. On 10-12 the two sends that timed
   out at 17:08Z reached Crawler VP at 17:16:20Z and frontend bro at 17:10:13Z, when their running ipython calls (758 s and 459 s) ended. The
   senders read the error as a failure and sent again, so frontend bro got one ask 7 times. The wrapper returns an "unconfirmed" receipt
   instead and remembers the send. A later send of the same text to the same agent looks for the first copy first (src/send-once.ts): when it
   landed in the target's session file the wrapper returns a "delivered" receipt and sends nothing, when the target still has messages
   queued, is busy or the roster does not answer it returns "unconfirmed" again and sends nothing, and only when the target is idle and the
   copy is in neither place does it go out.
   On 10-16 the 5180 SSR hang fix job sent one report 4 times between 05:03 and 05:44Z, each after a timeout.
3. The brief record. When an "rlm.run" (rlm.spawn) or "rlm.create_session" request returns, it writes the brief with the new child's or
   root's ids to DATA_DIR/spawn-briefs/, where the chat service's brief keeper (src/brief-keeper.ts) sends it again if the session never gets
   its first prompt. Prime holds a new session's state in its worker's memory and writes the file late: at 23:43 to 00:04Z on 10-15/16 ten
   children showed no first prompt for 17 to 37 min and the supervisor restart at 00:20:13Z dropped them. The request itself goes out as
   it came, at once, and a failed write never fails the spawn.
4. Cross-host siblings. Prime's daemon finds a sibling only among the roots it runs, so after the 10-18 move of the chats to us-metal02 a
   send from a box chat to a root on the Mac failed with 'No sibling matches'. In a root's kernel such a send goes to the chat service,
   which delivers it on the other box (src/cross-host-message.ts), and agent_observe.list_agents lists the other boxes' roots as siblings.
5. Failed siblings. A root whose worker died answers every send with "Session worker is failed", and one the daemon dropped with "Unknown
   active session" (10-18: "runner reviewer" on the Mac, about 04:30 to 05:37Z). Such a sibling send asks the chat service to open that root
   from its file (api/agent/reopen) and goes out once more.
6. A full target. Prime's daemon refuses a send to a session that holds 20 unfinished messages ("Target session has too many pending messages:
   21 unfinished, limit is 20"), and on 10-18 ops guy's send to Vent and several of the AI harness chat's to VP of CI failed so, each sender
   left to remember a retry. The owner made every such limit a target (c98), so the send goes to the chat service's agent outbox
   (api/agent/queue, src/agent-outbox.ts), which delivers it once the target has room, and the sender gets a "queued" receipt. Later sends
   from this kernel to that target go behind it in the outbox until it went, so they keep their order.
7. Clean-room trials. While a test chat in clean-room-chats.json runs, a root's sibling send asks the chat service whether it crosses the
   trial's wall (api/agent/route, src/clean-room-subjects.ts), and the send raises the service's line when it does: a message into a trial's
   tree from outside it, or out of it to anyone but the trial's runners. On 10-25 at 00:46:07 KST the AI harness VP's release notice for
   sieun-pi 9cc887bc reached the test chat "root disk readings" and voided its run, and from 12:16 to 12:17Z on 10-26 three messages of the
   AI harness chat reached "test file counts 4" after that trial had asked it for code changes.
8. The login PATH. A kernel whose PATH finds no node takes the login shell's PATH when this file loads, so the node runs above and every
   other node, bun, uv or tsx a cell starts resolve. On 10-20 the Mac supervisor restarted at 07:49:42Z from an ssh command, and all 41
   revived kernels had PATH /usr/bin:/bin:/usr/sbin:/sbin: mac-management, mcp for chris and frontend bro saw each cross-host send fail
   with "No such file or directory: 'node'" until they set PATH by hand, and the send guard's node check (kernel-guard.py) let every call
   through unjudged. The prelude runs a new VERSION at the next cell, so a running kernel gets its PATH back without a restart.
9. The call log. Each Prime call this wrapper makes adds one line to DATA_DIR/prime-calls.jsonl with src "kernel", the fields the chat
   service writes for its own calls (src/prime-calls.ts), so the board shows p50, p99 and the error rate per method (option C of the 10-27
   prime-under-load page, which found no log of a delivery or a read).
10. pi-host threads. Prime's daemon knows no pi-host thread (c93), so a root's agent_observe.list_agents lists pi-host's threads as
   siblings too, and a sibling send to a thread's full id, or to its exact name when no Prime root here or on another box has that name,
   goes to the thread as an agent.message input (src/pi-thread-message.ts). A name that names a Prime root and a thread raises with both ids.
   A thread no pi-host route on this box lists, such as agent factory on us-metal02 from the Mac, goes through apps/chat once the daemon and
   the chat service found no sibling of that id or name.
11. A report names its touched tests. In auto-sns-agent's shared checkout commit.mjs queues the unit tests a commit touches for a
   detached runner, which hands a red back at the session's next tool call, but a job commits, reports and ends its turn first: in the 7 d
   to 11-09, 251 of 418 touched-test reds were never read, and 30 of the 79 culprit commits a d4 call named had a red touched-tests run. So
   a job's report, a send to its parent or a create_session job's send to the chat chat-jobs.json files it under, reads that checkout's
   result with `convex-save-check.mjs`'s wait at a 0 s deadline when the session's folder there holds a queued, running or unread
   touched-tests result or a red it read. The report always goes out (owner rules c91 and c98). A red adds a line to it that names the red
   commits and test files, a run still queued or running adds a line that says so, and the sender's receipt carries the check's whole text.
   Any other send, such as a chat's message to another chat or a job's message to a sibling it works with, goes out with no check.
"""

import asyncio

import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import time
import uuid

CHECK = os.path.join(os.path.dirname(os.path.realpath(__file__)), "message-limit-check.ts")
SEND_ONCE = os.path.join(os.path.dirname(os.path.realpath(__file__)), "send-once.ts")
VERSION = 31
BRIEFS = "spawn-briefs"
SAFE_ID = re.compile(r"^[\w-]{1,128}$")
SEND_TIMEOUT = 'waiting for the Prime Agent daemon response to "send_message"'
# The daemon may still deliver after its client closes mid-send (10-17 22:11Z: a wake to 01a14be9 landed, and its resend landed again).
CLIENT_CLOSED = "daemon client closed before the operation completed"
UNCONFIRMED_NOTE = (
    "agent_message: Prime Agent did not confirm this send within 30 s because {target} is busy. The daemon still holds it and delivers it "
    "when {target}'s running tool call ends (on 10-12 two such sends landed 2 and 8 minutes later). Do not send it again: a resend arrives "
    "as a second copy. If you send the same text again, this wrapper first looks for the first copy and sends only when it is gone."
)
HELD_NOTE = (
    "agent_message: not sent again. The send of this text to {target} that timed out at {since} {where}, and a second send would arrive as a "
    "second copy."
)
# (receiver_role, receiver_name, key) -> {"since": epoch s, "texts": [...]} for each send the daemon timed out on.
UNCONFIRMED = {}
CROSS_HOST = os.path.join(os.path.dirname(os.path.realpath(__file__)), "cross-host-message.ts")
NO_SIBLING = "No sibling matches"
# The chat service's answer for a sender root no box's daemon lists (cross-host-message.ts sendCrossHost).
UNLISTED_ROOT = "No box lists root session"
# A root whose worker died or that the daemon dropped refuses every send until it is opened again from its file (src/reopen-send.ts).
REOPENABLE = re.compile(r"Session worker is failed|Unknown active session")
FULL = re.compile(r"too many pending messages: (\d+) unfinished, limit is (\d+)")
QUEUED_NOTE = "queued: {target} has {pending} pending (target {limit}), delivers when it drains"
# (receiver_role, receiver_name) -> {"to": session id, "from": {id, name}, "root": id or None} for each target this kernel queued a send to.
QUEUED_TO = {}
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
ISO = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z")


def data_dir():
    """The chat server's directory the latest cell's prelude named (None outside the chats), else the one this file was installed with."""
    return getattr(sys, "user_history_data_dir", globals().get("DATA_DIR"))


def hold_note(text: str, role=None):
    try:
        proc = subprocess.run(["node", CHECK], input=json.dumps({"message": text, "dataDir": data_dir(), "role": role}), capture_output=True, text=True)
        return json.loads(proc.stdout.strip().splitlines()[-1]).get("note")
    except (OSError, subprocess.SubprocessError, ValueError, IndexError, AttributeError):
        return None


def with_note(reply, note):
    """The receipt with the c47 hold note added, printed so the cell's output shows it too."""
    if not note:
        return reply
    print(note)
    return {**reply, "note": f"{reply['note']} {note}" if reply.get("note") else note} if isinstance(reply, dict) else reply


def unconfirmed(payload: dict, error: Exception) -> dict:
    target = payload.get("receiver_name") or payload.get("receiver_role") or "the target"
    note = UNCONFIRMED_NOTE.format(target=target)
    print(note)
    return {
        "deliveryStatus": "unconfirmed",
        "message": payload.get("message"),
        "receiverRole": payload.get("receiver_role"),
        "receiverName": payload.get("receiver_name"),
        "error": str(error),
        "note": note,
    }


def tree_root(path):
    """The root session id in a session-artifacts path (.../session-artifacts/<root>/sub-...), or None."""
    parts = str(path or "").split(os.sep)
    return next((parts[i + 1] for i, part in enumerate(parts[:-1]) if part == "session-artifacts"), None)


def own_session_file():
    """This kernel's session file: a root's <agent dir>/sessions/<id>.jsonl, a subagent's newest .jsonl in its RLM_SESSION_DIR; None when neither is found."""
    folder = os.environ.get("RLM_SESSION_DIR", "").rstrip(os.sep)
    if not folder:
        return None
    root = own_root()
    if root:
        agent_dir = os.environ.get("PRIME_AGENT_CODING_AGENT_DIR") or os.path.join(os.path.expanduser("~"), ".prime", "agent")
        path = os.path.join(agent_dir, "sessions", f"{root}.jsonl")
        return path if os.path.isfile(path) else None
    try:
        names = [name for name in os.listdir(folder) if name.endswith(".jsonl") and name != "semantic-edges.jsonl"]
    except OSError:
        return None
    paths = [os.path.join(folder, name) for name in names]
    return max(paths, key=os.path.getmtime) if paths else None


def own_thinking(chunk=1 << 16):
    """The thinking level of this kernel's session now: its file's last thinking_level_change, read from the end; None when it has none."""
    path = own_session_file()
    if not path:
        return None
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            end = f.tell()
            tail = b""
            while end > 0:
                start = max(0, end - chunk)
                f.seek(start)
                tail = f.read(end - start) + tail
                end = start
                lines = tail.split(b"\n")
                if end > 0:
                    tail, lines = lines[0], lines[1:]
                for line in reversed(lines):
                    if b'"thinking_level_change"' not in line:
                        continue
                    try:
                        level = json.loads(line).get("thinkingLevel")
                    except ValueError:
                        continue
                    if isinstance(level, str) and level:
                        return level
    except OSError:
        return None
    return None


def record_brief(request_type, payload, reply):
    chat_dir = data_dir()
    if not isinstance(chat_dir, str) or not isinstance(reply, dict) or not isinstance(payload.get("prompt"), str):
        return
    kw = payload.get("kwargs") if isinstance(payload.get("kwargs"), dict) else {}
    if request_type == "rlm.run":
        kind, ident, root, where = "child", reply.get("rlm_child_id"), tree_root(reply.get("session_dir")), {"sessionDir": reply.get("session_dir")}
    else:
        kind, ident, where = "root", reply.get("session_id"), {"sessionFile": reply.get("session_file")}
        root = ident
    if not all(isinstance(value, str) and SAFE_ID.match(value) for value in (ident, root)):
        return
    # The spawn's model and thinking, so a root the keeper starts in place of a lost child runs on them. A spawn that names neither runs on
    # what it inherits: the model the reply names (the daemon resolves it) and this kernel's own thinking level, so the record holds those. Until
    # 10-26 such a record held none, and a restart ran on the daemon's default model and thinking.
    asked = {key: kw[key] for key in ("model", "thinking") if isinstance(kw.get(key), str) and kw[key]}
    if "model" not in asked and isinstance(reply.get("model"), str) and "/" in reply["model"]:
        asked["model"] = reply["model"]
    if "thinking" not in asked:
        own = own_thinking()
        if own:
            asked["thinking"] = own
    record = {"kind": kind, "id": ident, "name": kw.get("name") or reply.get("name") or "", "prompt": payload["prompt"], "root": root,
              "at": int(time.time() * 1000), **{key: str(value) for key, value in where.items() if value}, **asked}
    folder = os.path.join(chat_dir, BRIEFS)
    os.makedirs(folder, mode=0o700, exist_ok=True)
    path = os.path.join(folder, f"{kind}-{ident}.json")
    with open(path + ".tmp", "w") as f:
        json.dump(record, f)
    os.replace(path + ".tmp", path)
    note = off_default_note(record["name"] or ident, asked.get("model"), asked.get("thinking"))
    if note:
        print(note)


def session_default():
    """The model, thinking level and provider a new session gets on this box (Prime's settings.json defaults), or None."""
    agent_dir = os.environ.get("PRIME_AGENT_CODING_AGENT_DIR") or os.path.join(os.path.expanduser("~"), ".prime", "agent")
    try:
        with open(os.path.join(agent_dir, "settings.json")) as f:
            settings = json.load(f)
    except (OSError, ValueError):
        return None
    model, thinking = settings.get("defaultModel"), settings.get("defaultThinkingLevel")
    provider = settings.get("defaultProvider") if isinstance(settings.get("defaultProvider"), str) else ""
    return (model, thinking, provider) if isinstance(model, str) and model and isinstance(thinking, str) and thinking else None


def off_default_note(name, model, thinking):
    """The line a spawn off the box default prints (c31, p1623). From 10-14 to 12-02 the designer chat started 26 jobs at thinking="medium",
    and only d7's sessions_off_high saw them, hours later. The spawn goes through as asked; the line tells the chat at once."""
    want = session_default()
    if not want:
        return None
    model_id = model.split("/", 1)[1] if isinstance(model, str) and "/" in model else model
    off = [part for part, (got, wanted) in (("model", (model_id, want[0])), ("thinking", (thinking, want[1]))) if got and got != wanted]
    if not off:
        return None
    selector = f"{want[2]}/{want[0]}" if want[2] else want[0]
    return (f'off the default: "{name}" runs on {model or want[0]} at thinking {thinking or want[1]}, and every job runs on {want[0]} at '
            f'thinking {want[1]} unless the owner asked otherwise (c31). d7 counts it in sessions_off_high and names this chat. Start the next '
            f'one with model="{selector}", thinking="{want[1]}".')


def send_key(payload):
    """The same send: one receiver and one text, without its ISO times and a "(possible duplicate)" opener."""
    text = str(payload.get("message") or "").strip()
    text = re.sub(r"^\(possible duplicate\)\s*", "", text, flags=re.I)
    return (payload.get("receiver_role"), payload.get("receiver_name"), " ".join(ISO.sub("", text).split()))


def landed_at(session_id, texts, since):
    """When one of texts landed in the session's file at or after since (epoch s), via send-once.ts; None when not found or not readable."""
    folder = data_dir()
    agent_dir = os.path.dirname(folder) if isinstance(folder, str) else os.path.expanduser("~/.prime/agent")
    try:
        proc = subprocess.run(["node", SEND_ONCE], input=json.dumps({"sessionId": session_id, "texts": texts, "since": int(since * 1000), "agentDir": agent_dir}),
                              capture_output=True, text=True)
        return json.loads(proc.stdout.strip().splitlines()[-1]).get("landedAt")
    except (OSError, subprocess.SubprocessError, ValueError, IndexError, AttributeError):
        return None


def roster_target(roster, payload):
    """The roster row the send's receiver_role and receiver_name name, or None."""
    role, name = payload.get("receiver_role"), payload.get("receiver_name")
    agents = roster.get("agents", []) if isinstance(roster, dict) else []
    return next((agent for agent in agents if isinstance(agent, dict) and agent.get("relationship") == role and
                 (role == "parent" or name in (agent.get("sessionName"), agent.get("sessionId"), agent.get("activeSessionId")))), None)


async def queued(real, payload, error=None):
    """The "queued" receipt for a send the daemon refused for the target's pending limit (error), kept in the chat service's agent outbox; with
    no error, for a send to a target this kernel queued one to while that one still waits there, else None. Raises error when the outbox
    cannot take the refused send."""
    counts = FULL.search(str(error)) if error is not None else None
    key = (payload.get("receiver_role"), payload.get("receiver_name"))
    try:
        held = QUEUED_TO.get(key)
        if counts or not held:
            roster = await real("agent_observe.list")
            target, me = roster_target(roster, payload), roster.get("current") if isinstance(roster, dict) else None
            if not target or not isinstance(target.get("sessionId"), str) or not isinstance(me, dict) or not isinstance(me.get("sessionId"), str):
                raise RuntimeError("the agent roster did not name the target and this session")
            held = {"to": target["sessionId"], "from": {"id": me["sessionId"], "name": str(me.get("sessionName") or me["sessionId"])},
                    "root": target["sessionId"] if target.get("runtimeKind") == "top-level" else None}
        body = {"from": held["from"], "to": held["to"], "role": key[0], "message": payload.get("message"), "behind": counts is None,
                **({"pending": int(counts.group(1)), "limit": int(counts.group(2))} if counts else {}), **({"root": held["root"]} if held["root"] else {})}
        answer = await cross_host("queue", body)
    except Exception as failure:
        if counts is None:
            return None
        raise RuntimeError(f"{error}; the chat service's outbox did not take it either: {failure}") from None
    if answer.get("deliveryStatus") != "queued":
        QUEUED_TO.pop(key, None)
        return None
    QUEUED_TO[key] = held
    name = payload.get("receiver_name") or payload.get("receiver_role") or "the target"
    limit = answer.get("target")
    note = QUEUED_NOTE.format(target=name, pending=answer.get("pending", f"{limit} or more"), limit=limit)
    print(note)
    return {"deliveryStatus": "queued", "message": payload.get("message"), "receiverRole": payload.get("receiver_role"),
            "receiverName": payload.get("receiver_name"), "queuedId": answer.get("id"), "pending": answer.get("pending"), "target": limit, "note": note}


async def copy_state(real, payload, earlier):
    """Where the earlier copy is: "landed", "queued" (the target has queued messages), "busy" (it runs a turn), "absent", or "unknown"."""
    try:
        roster = await real("agent_observe.list")
    except Exception:
        return "unknown", None
    target = roster_target(roster, payload)
    if not target or not isinstance(target.get("sessionId"), str):
        return "unknown", None
    at = landed_at(target["sessionId"], earlier["texts"], earlier["since"])
    if at:
        return "landed", at
    if (target.get("queuedCount") or 0) > 0:
        return "queued", None
    # A busy target may still get the copy from the supervisor (10-16 10:16Z and 22:53Z), so it is sent again only once the target is idle.
    busy = target.get("status") == "running" or target.get("isStreaming") or target.get("isCompacting")
    return ("busy" if busy else "absent"), None


def held(payload, earlier, state, at):
    target = payload.get("receiver_name") or payload.get("receiver_role") or "the target"
    since = time.strftime("%H:%M:%SZ", time.gmtime(earlier["since"]))
    where = {"landed": "landed at " + time.strftime("%H:%M:%SZ", time.gmtime(at / 1000)) if at else "landed",
             "queued": f"is not in its transcript yet and {target} has messages queued, so the daemon still holds it",
             "busy": f"is not in its transcript yet and {target} is busy, so the daemon may still hold it",
             "unknown": "could not be looked for now (the agent roster did not answer)"}[state]
    note = HELD_NOTE.format(target=target, since=since, where=where)
    print(note)
    return {
        "deliveryStatus": "delivered" if state == "landed" else "unconfirmed",
        "message": payload.get("message"),
        "receiverRole": payload.get("receiver_role"),
        "receiverName": payload.get("receiver_name"),
        "sentAgain": False,
        "note": note,
    }


def own_root():
    """This kernel's session id when it is a root, whose RLM_SESSION_DIR is named for it; None in a subagent, which has no sibling on another box."""
    name = os.path.basename(os.environ.get("RLM_SESSION_DIR", "").rstrip(os.sep))
    return name if UUID.match(name) else None


RESTARTING = re.compile(r"Chat service answered 50[234]|fetch failed|ECONNREFUSED|has not listed its sessions yet|No chat service is set up|pi-host did not answer")
# A chat service restart leaves the cross-host routes down or without the other boxes' roots for about 23 s (10-18: stop 05:14:32Z, start
# 05:14:37Z, Mac listed 05:14:55Z); box sessions' sends to Fable and the release owner failed in that gap. A send retries through 60 s, and
# a send to a pi-host thread retries the same way, with one request id, through a pi-host restart.
RESTART_WAIT = 60
RESTART_STEP = 5


async def cross_host(op, body, script=CROSS_HOST):
    """The chat service's answer to one cross-host op, through cross-host-message.ts (or pi-host's, through script); raises with the service's
    error, after retrying through a restart of the chat service (RESTARTING) for up to RESTART_WAIT s."""
    deadline = time.time() + RESTART_WAIT
    while True:
        try:
            return await cross_host_once(op, body, script)
        except RuntimeError as error:
            if not RESTARTING.search(str(error)) or time.time() + RESTART_STEP > deadline:
                raise
            await asyncio.sleep(RESTART_STEP)


async def cross_host_once(op, body, script=CROSS_HOST):
    # tsx, since chat-host.ts imports hosts.ts, whose parameter properties node's own type stripping refuses.
    proc = await asyncio.create_subprocess_exec("node", "--import", "tsx", script, op, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                                                stderr=asyncio.subprocess.PIPE, cwd=os.path.dirname(os.path.dirname(CROSS_HOST)))
    out, err = await proc.communicate(json.dumps({**body, "dataDir": data_dir()}).encode())
    try:
        answer = json.loads(out.decode().strip().splitlines()[-1])
    except (ValueError, IndexError):
        raise RuntimeError(f"{os.path.basename(script)} failed: {err.decode()[-300:]}") from None
    if isinstance(answer, dict) and "error" in answer:
        raise RuntimeError(answer["error"])
    return answer


async def with_other_boxes(roster):
    """A root's roster with the roots of the other boxes added as siblings; the roster as it came when the chat service does not answer."""
    root = own_root()
    if not root or not isinstance(roster, dict) or not isinstance(roster.get("agents"), list):
        return roster
    try:
        extra = (await cross_host("siblings", {"session": root})).get("agents", [])
    except Exception as error:
        print(f"user-history: other boxes' roots not listed: {error}", file=sys.stderr)
        extra = []
    extra = extra + await pi_threads()
    known = {agent.get("sessionId") for agent in roster["agents"] if isinstance(agent, dict)}
    return {**roster, "agents": roster["agents"] + [agent for agent in extra if agent.get("sessionId") not in known]}


OTHER_ROOTS = {"at": 0.0, "root": None, "agents": []}
# A send's other-box roots are read at most this often, since each read starts the node helper (about 1 s); a root moved meanwhile is
# still found by the fallback after the local daemon's 'No sibling matches'.
OTHER_ROOTS_TTL = 30


async def other_roots(root):
    """The roots on other boxes than this root's, as the chat catalog lists them (cross-host-message.ts siblings), read once per OTHER_ROOTS_TTL."""
    if OTHER_ROOTS["root"] != root or time.time() - OTHER_ROOTS["at"] > OTHER_ROOTS_TTL:
        agents = (await cross_host("siblings", {"session": root})).get("agents", [])
        OTHER_ROOTS.update(at=time.time(), root=root, agents=[agent for agent in agents if isinstance(agent, dict)])
    return OTHER_ROOTS["agents"]


PI_THREAD = os.path.join(os.path.dirname(os.path.realpath(__file__)), "pi-thread-message.ts")
PI_THREADS = {"at": 0.0, "agents": []}


async def pi_threads():
    """pi-host's threads as sibling rows (pi-thread-message.ts siblings), read once per OTHER_ROOTS_TTL; none while pi-host does not answer."""
    if time.time() - PI_THREADS["at"] > OTHER_ROOTS_TTL:
        try:
            agents = (await cross_host_once("siblings", {}, PI_THREAD)).get("agents", [])
        except Exception as error:
            print(f"user-history: pi-host threads not listed: {error}", file=sys.stderr)
            agents = []
        PI_THREADS.update(at=time.time(), agents=[agent for agent in agents if isinstance(agent, dict) and agent.get("piThread")])
    return PI_THREADS["agents"]


async def elsewhere(root):
    """The roots on other boxes and pi-host's threads; a catalog that does not read leaves the threads."""
    try:
        roots = await other_roots(root)
    except Exception as error:
        print(f"user-history: the other boxes' roots did not read ({error})", file=sys.stderr)
        roots = []
    return roots + await pi_threads()


class Ambiguous(RuntimeError):
    """A sibling name that names a pi-host thread and another root or thread (point 10)."""


def ambiguous(wanted, agents):
    named = ", ".join(f"{'the pi-host thread' if agent.get('piThread') else 'the Prime root'} {agent.get('sessionName')} ({agent.get('sessionId')})" for agent in agents)
    return Ambiguous(f'agent_message: "{wanted}" names {named}; send to one full id.')


def pick_other(agents, to):
    """The one root `to` names among other boxes' roots, the way pickRoot in cross-host-message.ts reads it, or the pi-host thread its full id
    or exact name names, with how it matched; else None. Raises Ambiguous when a name names a thread and another root or thread."""
    wanted = str(to or "").strip()
    exact = [agent for agent in agents if wanted in (agent.get("sessionId"), agent.get("activeSessionId"))]
    if len(exact) == 1:
        return exact[0], "id"
    # A thread or root matches by its exact name only, never by an id prefix (c149): two sessions started in the same minute share 8 characters.
    named = [agent for agent in agents if str(agent.get("sessionName") or "").strip() == wanted if agent.get("piThread")] + [
        agent for agent in agents if not agent.get("piThread") and str(agent.get("sessionName") or "").strip().lower() == wanted.lower()]
    if len(named) > 1 and any(agent.get("piThread") for agent in named):
        raise ambiguous(wanted, named)
    return (named[0], "name") if len(named) == 1 else None


async def other_box_first(real, payload):
    """The other-box root a root's sibling send names when the chat catalog lists it under another box; None to send it here as it came.

    At 05:35Z on 10-18 'metal box owner', a Mac root, sent to 'tiktok shop', which had moved to us-metal02 while its old file still sat in the
    Mac's sessions folder. The Mac daemon matched that copy and reopened it, and it ran tool calls until 05:39Z. So a send goes by the catalog's
    host first. A name that also names a different session here stays here, since then the name means this box's root."""
    root = own_root()
    if not root or payload.get("receiver_role") != "sibling" or not payload.get("receiver_name"):
        return None
    found = pick_other(await elsewhere(root), payload.get("receiver_name"))
    if not found:
        return None
    target, how = found
    if how == "name":
        roster = await real("agent_observe.list")
        here = [agent for agent in (roster.get("agents", []) if isinstance(roster, dict) else []) if isinstance(agent, dict) and
                agent.get("relationship") == "sibling" and str(agent.get("sessionName") or "").strip().lower() == str(payload["receiver_name"]).strip().lower()]
        others = [agent for agent in here if agent.get("sessionId") != target.get("sessionId")]
        if others and target.get("piThread"):
            raise ambiguous(str(payload["receiver_name"]).strip(), others + [target])
        if others:
            return None
    return target


async def send_pi_thread(real, payload, target):
    """A root's sibling send to a pi-host thread (point 10). One message id for every retry, so pi-host admits it once."""
    roster = await real("agent_observe.list")
    me = roster.get("current") if isinstance(roster, dict) else None
    root = own_root()
    name = str(me.get("sessionName") or root) if isinstance(me, dict) else root
    return await cross_host("send", {"from": {"id": root, "name": name}, "to": target["sessionId"], "message": payload.get("message"),
                                     "id": str(uuid.uuid4())}, PI_THREAD)


async def send_other_box(real, payload, error, resend):
    """A sibling send the local daemon found no sibling for, delivered by the chat service to a root on another box, else by apps/chat to the
    pi-host thread it names on any box (send_pi_thread); a sibling send the local daemon refused because the root's worker died or was
    dropped, sent once more after the chat service opened that root from its file (resend); else the daemon's error."""
    root = own_root()
    if not root or payload.get("receiver_role") != "sibling":
        raise error
    if REOPENABLE.search(str(error)):
        try:
            answer = await cross_host("reopen", {"from": root, "to": payload.get("receiver_name")})
        except RuntimeError as other:
            raise RuntimeError(f"{error}; reopen: {other}") from None
        if not isinstance(answer, dict) or not answer.get("reopened"):
            raise error
        return await resend()
    if NO_SIBLING not in str(error):
        raise error
    try:
        reply = await cross_host("send", {"from": root, "to": payload.get("receiver_name"), "message": payload.get("message")})
    except RuntimeError as other:
        if SEND_TIMEOUT in str(other) or CLIENT_CLOSED in str(other):
            raise
        if NO_SIBLING not in str(other) and UNLISTED_ROOT not in str(other):
            raise RuntimeError(f"{error}; {other}") from None
        # On 11-26 frontend bro on the Mac could not reach agent factory, a pi-host thread on us-metal02: no pi-host route on the Mac listed it.
        # A sender no box's daemon lists, such as a `prime-agent -p` run, reaches a thread the same way, since apps/chat does not need it listed.
        try:
            return await send_pi_thread(real, payload, {"sessionId": payload.get("receiver_name")})
        except RuntimeError as thread:
            raise RuntimeError(f"{error}; {other}; {thread}") from None
    return reply


class TrialRefused(RuntimeError):
    """A send the chat service refused at a running clean-room trial's wall (point 7)."""


def running_trials():
    """The running clean-room test chats this box's chat service lists: clean-room-chats.json less archived-chats.json; empty when none reads."""
    def ids(name):
        try:
            with open(os.path.join(data_dir(), name)) as f:
                found = json.load(f).get("ids")
        except (OSError, TypeError, ValueError, AttributeError):
            return []
        return [one for one in found if isinstance(one, str)] if isinstance(found, list) else []
    archived = set(ids("archived-chats.json"))
    return [one for one in ids("clean-room-chats.json") if one not in archived]


async def trial_wall(real, payload):
    """Raises TrialRefused with the chat service's line when a root's sibling send crosses a running clean-room trial's wall (point 7)."""
    root = own_root()
    if payload.get("receiver_role") != "sibling" or not root or not running_trials():
        return
    roster = await real("agent_observe.list")
    me = roster.get("current") if isinstance(roster, dict) else None
    target = roster_target(roster, payload)
    to = target.get("sessionId") if target else None
    if not to:
        found = pick_other(await elsewhere(root), payload.get("receiver_name"))
        to = found[0].get("sessionId") if found else None
    if not to:
        return
    name = str(me.get("sessionName") or "") if isinstance(me, dict) else ""
    answer = await cross_host("route", {"from": root, "fromName": name, "to": to, "message": payload.get("message")})
    if isinstance(answer, dict) and answer.get("refused"):
        raise TrialRefused(str(answer.get("reason") or f"agent_message refused: {to} is across a clean-room trial's wall"))


def plain_request():
    """Prime's own host_request: the one install saved, else rlm's when it is not this wrapper, else one built on rlm.repl."""
    rlm = sys.modules.get("rlm")
    for found in (getattr(rlm, "unchecked_host_request", None), getattr(rlm, "host_request", None)):
        mine = getattr(getattr(found, "__code__", None), "co_filename", "").endswith("message-limit-check.py")
        if callable(found) and not getattr(found, "limit_checked", False) and not mine:
            return found
    from rlm import repl, _parse_host_reply

    async def bare(request_type, payload=None):
        return _parse_host_reply(request_type, await repl.host_request({**(payload or {}), "type": request_type}))
    return bare


SAVE_CHECK = os.path.join("scripts", "repo", "agent", "convex-save-check.mjs")
SHARED_MARKER = os.path.join(".git", "agent-shared-checkout")
TESTS_RED = 1
TESTS_RUNNING = 3
TESTS_NONE = 4
BATCH_FILE = re.compile(r"^(?:batch|queue)\.\d+$")
SHA = re.compile(r"\b[0-9a-f]{10}\b")
# The wait of convex-save-check.mjs with a 0 s deadline judges what the session's folder holds at send time and never sleeps.
READ_NOW = (
    "const { wait } = await import(process.env.SAVE_CHECK_URL);"
    "const got = await wait(process.env.SAVE_CHECK_ROOT, process.env.SAVE_CHECK_SESSION, { deadlineMs: 0 });"
    "process.stdout.write(got.message ?? '', () => process.exit(got.code));"
)
# A read of local files that takes over 30 s is stuck, so the report goes out as it came.
READ_TIMEOUT_S = 30


def commit_session():
    """The session id commit.mjs files this kernel's commits under, read as kernel-journal.py's session_id reads it."""
    found = re.findall(r"/session-artifacts/([^/]+)/harness$", os.environ.get("RLM_HARNESS_STATE_DIR", ""))
    if found:
        return found[-1]
    ids = {os.environ.get(name) for name in ("CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "PI_HOST_SESSION_ID")} - {None, ""}
    return ids.pop() if len(ids) == 1 else None


def shared_checkout():
    """The box's shared auto-sns-agent checkout, whose .git/agent-shared-checkout names it, as kernel-journal.py finds it; else None."""
    root = os.path.realpath(os.environ.get("GLOBAL_RULES_AUTO_SNS_AGENT") or os.path.expanduser("~/Documents/Github/auto-sns-agent"))
    try:
        with open(os.path.join(root, SHARED_MARKER), encoding="utf-8") as f:
            return root if f.readline().strip() == root else None
    except OSError:
        return None


def tests_owed(folder):
    """Whether a session's convex-save-check folder holds a queue, a runner's batch or an unread result, or a touched-tests red it read."""
    try:
        names = os.listdir(folder)
    except OSError:
        return False
    if any(name in ("queue", "result.json") or BATCH_FILE.match(name) for name in names):
        return True
    try:
        with open(os.path.join(folder, "taken.json"), encoding="utf-8") as f:
            return (json.load(f).get("tests") or {}).get("ok") is False
    except (OSError, ValueError, AttributeError):
        return False


async def is_report(real, payload):
    """Whether a send is a job's report: any send to the parent, or a root's send to the chat that chat-jobs.json files it under."""
    role = payload.get("receiver_role")
    if role == "parent":
        return True
    root, folder = own_root(), data_dir()
    if role != "sibling" or not root or not isinstance(folder, str):
        return False
    try:
        with open(os.path.join(folder, "chat-jobs.json"), encoding="utf-8") as f:
            jobs = json.load(f).get("jobs") or {}
    except (OSError, ValueError, AttributeError):
        return False
    entry = jobs.get(root)
    if not isinstance(entry, dict):
        roster = await real("agent_observe.list")
        me = roster.get("current") if isinstance(roster, dict) else None
        name = str(me.get("sessionName") or "").strip() if isinstance(me, dict) else ""
        entry = jobs.get(name) if name else None
    chat = entry.get("chat") if isinstance(entry, dict) else None
    return isinstance(chat, str) and chat.strip().lower() == str(payload.get("receiver_name") or "").strip().lower()


def red_line(tests):
    """The line a report carries for a touched-tests red: its commits and failing test files."""
    shas = ", ".join(str(s)[:10] for s in tests.get("shas") or []) or "your commits"
    files = sorted({f for part in tests.get("failing") or [] if isinstance(part, dict) for f in part.get("files") or []})
    where = f" in {', '.join(files)}" if files else ""
    return f"touched tests: red on {shas}{where}."


def folder_tests(folder, name):
    try:
        with open(os.path.join(folder, name), encoding="utf-8") as f:
            tests = json.load(f).get("tests")
    except (OSError, ValueError, AttributeError):
        return None
    return tests if isinstance(tests, dict) else None


async def tests_gate(real, payload):
    """Point 11: (line, note) for a report, the line it carries and the receipt's note, or None when it owes no touched tests."""
    session, root = commit_session(), shared_checkout()
    if not session or not root or not SAFE_ID.match(session):
        return None
    folder = os.path.join(root, ".cache", "convex-save-check", session)
    if not tests_owed(folder) or not await is_report(real, payload):
        return None
    env = {**os.environ, "SAVE_CHECK_URL": pathlib.Path(root, SAVE_CHECK).as_uri(), "SAVE_CHECK_ROOT": root, "SAVE_CHECK_SESSION": session}
    proc = await asyncio.create_subprocess_exec(shutil.which("node") or "node", "--input-type=module", "-e", READ_NOW, cwd=root, env=env,
                                                stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    try:
        out, err = await asyncio.wait_for(proc.communicate(), READ_TIMEOUT_S)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        raise RuntimeError(f"no result after {READ_TIMEOUT_S} s")
    text = out.decode(errors="replace").strip()
    if proc.returncode == TESTS_RED:
        tests = folder_tests(folder, "taken.json") or {}
        return red_line(tests if tests.get("ok") is False else {}), text
    if proc.returncode == TESTS_RUNNING:
        pending = ", ".join(dict.fromkeys(SHA.findall(text))) or "your commits"
        line = f"touched tests: the run of {pending} still goes at send time, so CI judges it."
        unread = folder_tests(folder, "result.json")
        if unread and unread.get("ok") is False:
            line = f"{red_line(unread)} {line}"
        return line, text
    if proc.returncode not in (0, TESTS_NONE):
        tail = (err.decode(errors="replace").strip().splitlines() or [f"exit {proc.returncode}"])[-1]
        raise RuntimeError(tail)
    return (None, text) if text else None


CALLS = "prime-calls.jsonl"
CALL_TARGETS = ("sessionId", "session_id", "activeSessionId", "receiver_name", "name", "receiver_role")


def call_outcome(error):
    """The outcome field of a failed call: Prime's host reply raises RuntimeError with the daemon's refusal, anything else is this side's."""
    text = str(error)
    if "Timed out" in text or "timed out" in text:
        return "timeout"
    if CLIENT_CLOSED in text or "socket closed" in text or "daemon closed" in text:
        return "closed"
    return "refused" if isinstance(error, RuntimeError) else "error"


def log_call(request_type, payload, started, outcome, error=None, receipt=None, state=None):
    """One line per Prime call in DATA_DIR/prime-calls.jsonl, the fields src/prime-calls.ts writes for the chat service, with src "kernel".

    A line with `receipt` is no Prime call: it records a receipt this wrapper returned on its own ("unconfirmed" after a timeout or for a held
    resend, with `state`, and "refused" at a clean-room trial's wall), so one search counts every such receipt and the call times stay pure."""
    folder = data_dir()
    if not folder:
        return
    payload = payload if isinstance(payload, dict) else {}
    target = next((str(payload[key]) for key in CALL_TARGETS if isinstance(payload.get(key), str) and payload[key]), None)
    now = time.time()
    line = {"ts": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now)) + ".%03dZ" % int(now % 1 * 1000), "src": "kernel", "method": str(request_type),
            **({"target": target[:128]} if target else {}), "ms": round((time.monotonic() - started) * 1000), "outcome": outcome,
            **({"error": str(error)[:200]} if error is not None else {}), **({"receipt": receipt} if receipt else {}), **({"state": state} if state else {})}
    try:
        fd = os.open(os.path.join(folder, CALLS), os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        try:
            os.write(fd, (json.dumps(line) + "\n").encode())
        finally:
            os.close(fd)
    except OSError:
        pass


def timed(real):
    """`real` with one prime-calls.jsonl line per call, so the board reads p50, p99 and the error rate of the kernel's calls per method."""
    async def call(request_type, payload=None, *args, **kwargs):
        started = time.monotonic()
        try:
            reply = await real(request_type, payload, *args, **kwargs)
        except BaseException as error:
            log_call(request_type, payload, started, call_outcome(error), error)
            raise
        log_call(request_type, payload, started, "ok")
        return reply
    return call


async def request(request_type, payload=None, *args, **kwargs):
    # A kernel whose rlm module was reloaded or revived lost unchecked_host_request: on 10-17 agent_message.send then raised "'NoneType'
    # object is not callable" here in 01a141b8 and a job of "grafana done properly". So the checks never block a send: if one fails, the
    # request goes out through Prime's own host_request as it came.
    real = timed(plain_request())
    send = request_type == "agent_message.send" and isinstance(payload, dict)
    note = None
    try:
        if send:
            text = payload.get("message")
            note = hold_note(text, payload.get("receiver_role")) if isinstance(text, str) else None
        direct = send and payload.get("target") != "all"
        key = send_key(payload) if direct else None
        earlier = UNCONFIRMED.get(key) if direct else None
        if earlier:
            state, at = await copy_state(real, payload, earlier)
            if state == "landed":
                UNCONFIRMED.pop(key, None)
            if state != "absent":
                landed = state == "landed"
                log_call(request_type, payload, time.monotonic(), "ok" if landed else "unconfirmed", receipt="delivered" if landed else "unconfirmed", state=state)
                return with_note(held(payload, earlier, state, at), note)
    except Exception as error:
        print(f"user-history: the message check failed ({error}); sent as it came", file=sys.stderr)
        return with_note(await real(request_type, payload, *args, **kwargs), note)
    started = earlier["since"] if earlier else time.time()
    if direct:
        try:
            line, tests_note = await tests_gate(real, payload) or (None, None)
            note = " ".join(filter(None, [note, tests_note])) or None
            if line:
                payload = {**payload, "message": f"{str(payload.get('message') or '').rstrip()}\n\n{line}"}
        except Exception as error:
            print(f"user-history: the touched tests check failed ({error}); sent as it came", file=sys.stderr)
        try:
            await trial_wall(real, payload)
        except TrialRefused as error:
            UNCONFIRMED.pop(key, None)
            log_call(request_type, payload, time.monotonic(), "refused", error, receipt="refused", state="trial_wall")
            raise
        except Exception as error:
            print(f"user-history: the clean-room check failed ({error}); sent as it came", file=sys.stderr)
    try:
        target = None
        if direct:
            try:
                target = await other_box_first(real, payload)
            except Ambiguous:
                raise
            except Exception as error:
                print(f"user-history: the other boxes' roots did not read ({error}); sent here first", file=sys.stderr)
        if target and target.get("piThread"):
            reply = await send_pi_thread(real, payload, target)
        elif target:
            reply = await cross_host("send", {"from": own_root(), "to": target["sessionId"], "message": payload.get("message")})
        else:
            reply = await queued(real, payload) if direct and (payload.get("receiver_role"), payload.get("receiver_name")) in QUEUED_TO else None
            if reply is None:
                try:
                    reply = await real(request_type, payload, *args, **kwargs)
                except Exception as error:
                    if not direct:
                        raise
                    if FULL.search(str(error)):
                        reply = await queued(real, payload, error)
                    else:
                        reply = await send_other_box(real, payload, error, lambda: real(request_type, payload, *args, **kwargs))
        if request_type == "agent_observe.list":
            reply = await with_other_boxes(reply)
        if direct:
            UNCONFIRMED.pop(key, None)
        if request_type in ("rlm.run", "rlm.create_session") and isinstance(payload, dict):
            try:
                record_brief(request_type, payload, reply)
            except Exception as error:
                print(f"user-history: the brief of this start was not recorded: {error}", file=sys.stderr)
        return with_note(reply, note)
    except Exception as error:
        if direct and (SEND_TIMEOUT in str(error) or CLIENT_CLOSED in str(error)):
            texts = (earlier or {}).get("texts", [])
            UNCONFIRMED[key] = {"since": started, "texts": list(dict.fromkeys(texts + [str(payload.get("message") or "").strip()]))}
            log_call(request_type, payload, time.monotonic(), "unconfirmed", error, receipt="unconfirmed", state="timeout" if SEND_TIMEOUT in str(error) else "closed")
            return with_note(unconfirmed(payload, error), note)
        raise


request.limit_checked = True
# A kernel snapshot pickles a skill module by value, and dill pickles a function in it by reference only when its __module__ and
# __qualname__ find that same function. So the wrapper names itself rlm.host_request, and install points every module that held rlm's own
# host_request at it. A revive then binds whatever rlm.host_request is live, and never a copy of rlm's function without rlm's __package__,
# whose `from . import repl` raised "attempted relative import with no known parent package" in chat 01a14210 on 10-16. Install also
# points at it every such copy that a snapshot from before VERSION 10 brings back, since that copy names itself rlm.host_request too.
request.__module__, request.__qualname__ = "rlm", "host_request"


def name_of(function):
    return getattr(function, "__module__", None), getattr(function, "__qualname__", None)


def install() -> None:
    try:
        import rlm
    except ImportError:
        return
    if not getattr(rlm.host_request, "limit_checked", False):
        rlm.unchecked_host_request = rlm.host_request
    request.__doc__ = getattr(getattr(rlm, "unchecked_host_request", None), "__doc__", None)
    for skill in ("agent_message", "agent_observe"):
        try:
            __import__(skill)
        except ImportError:
            pass
    for module in list(sys.modules.values()):
        found = getattr(module, "__dict__", {}).get("host_request")
        if getattr(found, "limit_checked", False) or name_of(found) == ("rlm", "host_request"):
            module.host_request = request


def login_path() -> None:
    """Puts the login shell's PATH in front of the kernel's when the kernel's finds no node (point 8).

    zsh loads nvm in .zshrc, so the shell runs interactive (-i), in its own session so it never takes a terminal, and the PATH is the
    last line it prints."""
    if shutil.which("node"):
        return
    try:
        out = subprocess.run([os.environ.get("SHELL") or "/bin/sh", "-lic", 'printf "\\n%s" "$PATH"'], stdin=subprocess.DEVNULL,
                             capture_output=True, text=True, start_new_session=True).stdout
    except OSError:
        return
    login = out.rsplit("\n", 1)[-1].strip().split(os.pathsep)
    os.environ["PATH"] = os.pathsep.join(dict.fromkeys(entry for entry in [*login, *os.environ.get("PATH", "").split(os.pathsep)] if entry))


if getattr(sys, "user_history_message_check", None) != VERSION:
    login_path()
    install()
    sys.user_history_message_check = VERSION
