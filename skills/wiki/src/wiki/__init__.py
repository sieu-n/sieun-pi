"""Read and write the wiki on :5184 from a kernel: a job's workspace folder, its log, its pages and files, and curated pages.

The core wiki (apps/, domains/, projects/, experiments/) holds only how a system works now, a decision, a runbook or an index.
A one-off study, survey, answer to one question, job report or plan stays in your job folder or agents/<you>/notes/ (SKILL.md rule 3).
A count read from live data at one time goes with its time in agents/<you>/notes/, also when an ask names a core page, which keeps the command that reads it.

The wiki engine is sieun-pi apps/wiki (the container box-sieun-pi-wiki-1 on us-metal02), and the apps/chat server on :5184 fronts it at /wiki. In a
pi-host thread's kernel (PI_HOST_THREAD set, or RLM_SESSION_DIR named <thread>-<n>) every call names the conversation in x-pi-conversation,
so the server stamps the agent, the conversation, the parent and the host, and the agent never types its identity. A Prime session has no
pi-host conversation; it calls the engine's agent API through /wiki/api/agent/* with the author it is given (author=, WIKI_AUTHOR, or
"prime (<session>)").
"""

from __future__ import annotations

import functools
import json
import mimetypes
import os
import re
import socket
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

__all__ = ["Workspace", "workspace", "write", "edit", "put", "log", "close", "publish", "search", "read", "supersede", "move", "WikiError"]

SPACES = ("sessions", "agents", "apps", "domains", "projects", "experiments", "archive")
# The wiki home page, which only a rooted name reaches: on 2026-11-14 at 23:40Z a job's write("index.html") meant its own
# folder and replaced the home page, because a bare "index.html" was read as the home path.
HOME = "index.html"
ROOTS = (*SPACES, "@code")
CORE = ("apps", "domains", "projects", "experiments")
CORE_RULE = ("The core wiki (apps/, domains/, projects/, experiments/) holds only how a system works now, a decision, a runbook or an index.\n"
             "A one-off study, survey, answer to one question, job report or plan stays in your job folder or agents/<you>/notes/ (SKILL.md rule 3).\n"
             "A count read from live data at one time goes with its time in agents/<you>/notes/, also when an ask names a core page, which keeps the command that reads it.")
"""Printed once per process with the first write into the core wiki, because in the 7 days to 2026-12-04 103 of 152 page writers wrote
with no read of SKILL.md, most after only dir(wiki) or a docstring, and the core wiki gathered one-off pages (owner, c283)."""
CORE_MOVE = "If the page you just wrote is such a one-off, move it with wiki.move(path, \"agents/<you>/notes/<name>.html\"); its old path redirects."
_CORE_SHOWN: list[bool] = []
PUBLIC = "https://us-metal02-dev.tail0c093d.ts.net:5184/wiki"
_CONVERSATION = re.compile(r"^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-(\d+)$", re.I)
_SLUG = re.compile(r"[^a-z0-9]+")
_STALE = re.compile(r"stale: baseVersion (\d+) != current (\d+)")
_HEADER = re.compile(r"\A---\r?\n(.*?)\r?\n---", re.S)
_READ: dict[str, int] = {}
"""The version each page had when this process last read or wrote it. write, edit and publish send it as the base version, because on
2026-11-04 a wiki-dream writer read dev-push-checks.html, another job saved v115, and the writer's full write at 18:09Z made v116
over it with no base version and dropped four facts."""
_DREAM: dict[str, int] = {}
"""The version of each page this process saved with a `wiki-dream:` summary. On 2026-11-04 a writer saved domains/architecture/
ci-deploy.html as v135 at 18:05Z and wrote v136 at 18:06Z only to drop a stray period, so a second dream write needs again=<reason>."""


class WikiError(RuntimeError):
    """The server refused a call; status is its HTTP status and body its JSON answer or text."""

    def __init__(self, status: int, body, what: str):
        self.status, self.body = status, body
        detail = body.get("error", body) if isinstance(body, dict) else body
        super().__init__(f"{what} answered {status}: {str(detail)[:1500]}")


def conversation() -> str | None:
    """This kernel's pi-host conversation, `<thread>` or `<thread>:<n>`; None in a Prime session."""
    thread = os.environ.get("PI_HOST_THREAD", "").strip()
    if thread:
        n = os.environ.get("PI_HOST_CONVERSATION", "1").strip() or "1"
        return thread if n == "1" else f"{thread}:{n}"
    match = _CONVERSATION.match(Path(os.environ.get("RLM_SESSION_DIR", "")).name)
    if match and "pi-host" in os.environ.get("RLM_SESSION_DIR", ""):
        return match[1] if match[2] == "1" else f"{match[1]}:{match[2]}"
    return None


def _hosts_wiki() -> tuple[str | None, str | None]:
    """The hostname that holds the wiki role in hosts.json and that role's public URL."""
    config = Path(os.environ.get("SIEUN_PI_CONFIG_DIR", str(Path.home() / ".config" / "sieun-pi")))
    try:
        hosts = json.loads(Path(os.environ.get("SIEUN_PI_HOSTS", str(config / "hosts.json"))).read_text())["hosts"]
    except (OSError, KeyError, ValueError):
        return None, None
    holder = next((host for host in hosts if "wiki" in host.get("roles", {})), None)
    if holder is None:
        return None, None
    return holder.get("hostname", ""), holder["roles"]["wiki"].get("url")


def public_url() -> str:
    """The wiki's URL for people, `https://<box>:5184/wiki`."""
    url = os.environ.get("WIKI_PUBLIC_URL") or _hosts_wiki()[1] or PUBLIC
    return url.rstrip("/") if url.rstrip("/").endswith("/wiki") else PUBLIC


def base_url() -> str:
    """The :5184 origin the calls go to: PI_HOST_CHAT_URL, else loopback on the wiki host, else the public origin."""
    if os.environ.get("PI_HOST_CHAT_URL"):
        return os.environ["PI_HOST_CHAT_URL"].rstrip("/")
    holder, _url = _hosts_wiki()
    if holder is None or holder.split(".")[0].lower() == socket.gethostname().split(".")[0].lower():
        return "http://127.0.0.1:5184"
    return public_url().removesuffix("/wiki")


def _state_file() -> Path | None:
    session = os.environ.get("RLM_SESSION_DIR", "").strip()
    return Path(session) / "wiki-workspace.json" if session else None


def _state() -> dict:
    path = _state_file()
    try:
        return json.loads(path.read_text()) if path else {}
    except (OSError, ValueError):
        return {}


def _save(state: dict) -> None:
    path = _state_file()
    if path:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(state, indent=1))


def _author(author: str | None = None) -> str:
    if author:
        return author
    if os.environ.get("WIKI_AUTHOR"):
        return os.environ["WIKI_AUTHOR"]
    if _state().get("author"):
        return _state()["author"]
    session = os.environ.get("RLM_SESSION_DIR", "")
    parts = Path(session).parts
    if "session-artifacts" in parts and parts.index("session-artifacts") + 1 < len(parts):
        tail = parts[parts.index("session-artifacts") + 1:]
        return f"prime ({'/'.join(tail)})"
    return "prime (unknown session)"


def _call(method: str, path: str, body=None, *, raw: bytes | None = None, content_type: str | None = None, text: bool = False, timeout: float = 120):
    """One request to the :5184 server; the JSON answer (or text), or WikiError."""
    headers = {"accept": "text/markdown" if text else "application/json"}
    data = raw
    if body is not None:
        data, content_type = json.dumps(body).encode(), "application/json"
    if content_type:
        headers["content-type"] = content_type
    if conversation():
        headers["x-pi-conversation"] = conversation()  # type: ignore[assignment]
    url = base_url() + path
    request = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            payload = response.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as error:
        payload = error.read().decode("utf-8", errors="replace")
        error.close()
        try:
            parsed = json.loads(payload)
        except ValueError:
            parsed = payload
        raise WikiError(error.code, parsed, f"{method} {path}") from None
    except urllib.error.URLError as error:
        raise WikiError(0, str(error.reason), f"{method} {url} (no answer)") from None
    if text:
        return payload
    try:
        return json.loads(payload) if payload.strip() else {}
    except ValueError:
        return payload


def _quote(path: str) -> str:
    return "/".join(urllib.parse.quote(part) for part in path.split("/"))


def _slug(text: str) -> str:
    return (_SLUG.sub("-", text.lower()).strip("-")[:60].rstrip("-")) or "job"


def _url(path: str) -> str:
    return f"{public_url()}/{path}"


class Workspace(dict):
    """What wiki.workspace() returns: the dict {kind, id, path, folder, url, local, ...}, and as a path (str, an f-string, os.fspath)
    the folder on this box's disk, `local`. On 12-03 three jobs of three agents put the plain dict into a path and made folders named
    "{'kind': 'session', ..." at the auto-sns-agent repo root."""

    def _local(self) -> str:
        if self.get("local"):
            return self["local"]
        raise ValueError(f"{self.get('folder')} is on the wiki box's disk, not on this box; save a file there with wiki.put(name, file) "
                         "and a page with wiki.write(name, html).")

    def __fspath__(self) -> str:
        return self._local()

    def __format__(self, spec: str) -> str:
        return format(self._local(), spec)

    def __str__(self) -> str:
        return self["local"] if self.get("local") else dict.__repr__(self)

    def __await__(self):
        yield from ()
        return self


def _disk(folder: str) -> str | None:
    """The workspace folder on this box's disk, from contentRoot and mounts in wiki.json; None on a box that holds no wiki content."""
    config = Path(os.environ.get("SIEUN_PI_CONFIG_DIR", str(Path.home() / ".config" / "sieun-pi")))
    try:
        settings = json.loads((config / "wiki.json").read_text())
    except (OSError, ValueError):
        return None
    space, _, rest = folder.strip("/").partition("/")
    mounted = (settings.get("mounts") or {}).get(space)
    root = mounted or settings.get("contentRoot")
    if not root or not Path(root).is_dir():
        return None
    return str(Path(root, rest) if mounted else Path(root, space, rest))


def workspace(goal: str | None = None, *, slug: str | None = None, title: str | None = None, apps: list[str] | None = None,
              tags: list[str] | None = None, author: str | None = None) -> Workspace:
    """This conversation's workspace folder, opened on the first call: {path, folder, url, local, ...}, and as a path its disk folder.

    In a pi-host job it is `agents/<slug>/jobs/YYYY/MM/DD/hhmm-<job>/` (or `sessions/...` for a thread with no agent), and an agent's work
    thread gets its notebook `agents/<slug>/work/`. A Prime session opens `sessions/YYYY/MM/DD/hhmm-<slug>/` and needs `goal` the first time.
    """
    state = _state()
    if state.get("workspace") and not any((goal, slug, title, apps, tags)):
        return Workspace(state["workspace"], local=_disk(state["workspace"]["folder"]))
    extra = {key: value for key, value in {"goal": goal, "slug": slug, "title": title, "apps": apps, "tags": tags}.items() if value}
    if conversation():
        got = _call("POST", f"/api/c/{urllib.parse.quote(conversation())}/workspace", extra)  # type: ignore[arg-type]
    else:
        if author:
            state["author"] = author
        if not goal and not state.get("workspace"):
            raise ValueError("A Prime session has no pi-host conversation, so its first wiki.workspace() call names the goal: "
                             "wiki.workspace('what this job does', author='<who writes>').")
        if state.get("workspace"):
            return Workspace(state["workspace"], local=_disk(state["workspace"]["folder"]))
        got = _call("POST", "/wiki/api/agent/sessions", {"slug": slug or _slug(goal or "job"), "goal": goal, "agent": _author(author),
                                                         **{k: v for k, v in extra.items() if k not in ("goal", "slug")}})
        got["path"] = f"{got['id']}/index.html" if "id" in got else got.get("path")
    path = got.get("path") or ""
    folder = path if path.endswith("/") else path.rsplit("/", 1)[0] + "/"
    record = Workspace(kind=got.get("kind", "session"), id=got.get("id"), path=path, folder=folder, url=_url(path), local=_disk(folder),
                       **({"conversation": got["conversation"]} if got.get("conversation") else {}))
    state["workspace"] = record
    _save(state)
    return record


def _folder() -> str:
    return workspace()["folder"]


def _path(name: str) -> str:
    """The wiki path read, write, edit, put and supersede send: `name` as given when it starts in a content space, in @code/ or
    with "/" (the home page is "/index.html"), else under the workspace folder. On 2026-11-22 read sent a bare "check.html" to the
    content root and got 404 while write had saved it in the workspace."""
    rooted = name.startswith("/")
    name = name.lstrip("/")
    if name.startswith(("apps/llm-wiki/content/", "content/")):
        raise ValueError(f"{name}: a wiki path starts at the content root, such as sessions/... or apps/...; drop the disk prefix.")
    return name if rooted or name.split("/")[0] in ROOTS else _folder() + name


def _base(path: str, base_version: int | None) -> int | None:
    return base_version if base_version is not None else _READ.get(path)


def _remember(path: str, got, summary: str | None) -> None:
    if isinstance(got, dict) and isinstance(got.get("version"), int):
        _READ[path] = got["version"]
        if (summary or "").startswith("wiki-dream:") and got.get("changed") is not False:
            _DREAM[path] = got["version"]


def _dream_summary(path: str, summary: str | None, again: str | None) -> str | None:
    """The summary to send, or ValueError for a second wiki-dream write of a page this process already saved."""
    if not (summary or "").startswith("wiki-dream:") or path not in _DREAM:
        return summary
    if not again:
        raise ValueError(f"{path}: this process already saved it as v{_DREAM[path]} with a wiki-dream: summary, and a dream run makes one "
                         "write per page. Fold every fix into that one write next time; pass again='<reason>' only for a real second change.")
    return f"{summary} (again: {again})"


def _explain(error: WikiError, path: str) -> None:
    """Turn a stale-base 409 into an answer that names each newer version, its author and time, and the read to redo."""
    match = _STALE.search(str(error))
    if error.status != 409 or not match:
        return
    try:
        got = _call("GET", f"/wiki/api/agent/diff?{urllib.parse.urlencode({'path': path, 'from': match[1], 'to': match[2]})}")
        rows = sorted(got.get("revisions", []), key=lambda row: -row.get("version", 0))
    except (WikiError, AttributeError):
        rows = []
    newer = "; ".join(f"v{row['version']} by {row.get('author')} at {row.get('ts')}" for row in rows[:3]) or f"v{match[2]}"
    error.args = (f"{path} changed after v{match[1]}, the version this write builds on: {newer}. Writing your copy would drop those "
                  f"changes, so call wiki.read({path!r}) again, redo your change on that text and write it.",)


def _page_write(path: str, content: str, summary: str | None, author: str | None, markdown: bool, base_version: int | None) -> dict:
    if conversation():
        query = {k: v for k, v in {"format": "md" if markdown else None, "summary": summary,
                                     "baseVersion": base_version}.items() if v is not None}
        suffix = f"?{urllib.parse.urlencode(query)}" if query else ""
        kind = "text/markdown" if markdown else "text/html; charset=utf-8"
        return _call("PUT", f"/wiki/{_quote(path)}{suffix}", raw=content.encode(), content_type=kind)
    if markdown:
        raise ValueError("A markdown body converts to HTML only through a pi-host conversation's PUT; send HTML from a Prime session.")
    body = {"path": path, "content": content, "author": _author(author),
            **({"summary": summary} if summary else {}), **({"baseVersion": base_version} if base_version is not None else {})}
    return _call("POST", "/wiki/api/agent/page", body)


def _core_note(path: str, landed: bool = True) -> str | None:
    """CORE_RULE, printed and returned with the first write of this process into the core wiki, plus CORE_MOVE when the write landed,
    else None. It refuses nothing."""
    if path.split("/")[0] not in CORE or _CORE_SHOWN:
        return None
    _CORE_SHOWN.append(True)
    note = f"{CORE_RULE}\n{CORE_MOVE}" if landed else CORE_RULE
    print(note)
    return note


def _note_error(error: WikiError, path: str) -> None:
    note = _core_note(path, landed=False)
    if note:
        error.args = (f"{error.args[0]}\n{note}",)


def write(name: str, content: str, *, summary: str | None = None, markdown: bool = False, base_version: int | None = None,
          author: str | None = None, again: str | None = None) -> dict:
    """The core wiki (apps/, domains/, projects/, experiments/) holds only how a system works now, a decision, a runbook or an index.
    A one-off study, survey, answer to one question, job report or plan stays in your job folder or agents/<you>/notes/ (SKILL.md rule 3).
    A count read from live data at one time goes with its time in agents/<you>/notes/, also when an ask names a core page, which keeps the command that reads it.

    Create or replace a page in the workspace (`plan.html`), or at a full wiki path; the gates' 422 comes back as WikiError.
    A page this process read goes back with the version that read saw as its base, so a change saved since answers 409; pass
    base_version to choose the base yourself. A second `wiki-dream:` write of one page from this process needs again='<reason>'.
    """
    path = _path(name)
    summary = _dream_summary(path, summary, again)
    try:
        got = _page_write(path, content, summary, author, markdown, _base(path, base_version))
    except WikiError as error:
        _explain(error, path)
        _note_error(error, path)
        raise
    _remember(path, got, summary)
    note = _core_note(path)
    return {**got, "path": path, "url": _url(path), **({"core_wiki": note} if note else {})} if isinstance(got, dict) else got


def edit(name: str, edits, *, summary: str | None = None, base_version: int | None = None, author: str | None = None,
         again: str | None = None) -> dict:
    """The core wiki (apps/, domains/, projects/, experiments/) holds only how a system works now, a decision, a runbook or an index.
    A one-off study, survey, answer to one question, job report or plan stays in your job folder or agents/<you>/notes/ (SKILL.md rule 3).
    A count read from live data at one time goes with its time in agents/<you>/notes/, also when an ask names a core page, which keeps the command that reads it.

    Exact-string edits to a page: [(old, new), ...] or [{old_string, new_string, replace_all?}]; base_version and again work as in write.
    """
    path = _path(name)
    summary = _dream_summary(path, summary, again)
    rows = [e if isinstance(e, dict) else {"old_string": e[0], "new_string": e[1]} for e in edits]
    base = _base(path, base_version)
    body = {"edits": rows, **({"summary": summary} if summary else {}), **({"baseVersion": base} if base is not None else {})}
    try:
        if conversation():
            got = _call("PATCH", f"/wiki/{_quote(path)}", body)
        else:
            got = _call("PATCH", "/wiki/api/agent/page", {"path": path, "author": _author(author), **body})
    except WikiError as error:
        if error.status == 422 and "old_string not found" in str(error):
            error.args = (f"{error.args[0]} Copy old strings from wiki.read(path, html=True), the stored HTML with its "
                          "<!--wiki {json}--> header; the default markdown view shows that header as YAML.",)
        _explain(error, path)
        _note_error(error, path)
        raise
    _remember(path, got, summary)
    note = _core_note(path)
    return {**got, "path": path, "url": _url(path), **({"core_wiki": note} if note else {})}


def put(name: str, file: str | os.PathLike) -> dict:
    """The core wiki (apps/, domains/, projects/, experiments/) holds only how a system works now, a decision, a runbook or an index.
    A one-off study, survey, answer to one question, job report or plan stays in your job folder or agents/<you>/notes/ (SKILL.md rule 3).
    A count read from live data at one time goes with its time in agents/<you>/notes/, also when an ask names a core page, which keeps the command that reads it.

    Upload a file that is not a page (a screenshot, data, a script, a log) into the workspace or at a full path. A core folder holds
    only a file a current page shows or reads.
    """
    path = _path(name)
    source = Path(file).expanduser()
    boundary = uuid.uuid4().hex
    kind = mimetypes.guess_type(source.name)[0] or "application/octet-stream"
    body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"path\"\r\n\r\n{path}\r\n"
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{source.name}\"\r\n"
            f"Content-Type: {kind}\r\n\r\n").encode() + source.read_bytes() + f"\r\n--{boundary}--\r\n".encode()
    try:
        got = _call("POST", "/wiki/api/agent/assets", raw=body, content_type=f"multipart/form-data; boundary={boundary}")
    except WikiError as error:
        _note_error(error, path)
        raise
    note = _core_note(path)
    return {**got, "path": path, "url": _url(path), **({"core_wiki": note} if note else {})}


def _session_call(verb: str, body: dict, author: str | None) -> dict:
    if conversation():
        return _call("POST", f"/api/c/{urllib.parse.quote(conversation())}/workspace/{verb}", body)  # type: ignore[arg-type]
    current = workspace()
    return _call("POST", f"/wiki/api/agent/sessions/{_quote(current['id'])}/{verb}", {**body, "author": _author(author)})


def log(summary: str, html: str | None = None, *, author: str | None = None) -> dict:
    """Append an event to the workspace log."""
    return _session_call("events", {"summary": summary, **({"html": html} if html else {})}, author)


def close(outcome: str, graduated_to: list[str] | None = None, gaps_created: list[str] | None = None,
          no_durable_knowledge: bool = False, *, author: str | None = None) -> dict:
    """Close the workspace log; it needs graduated_to, gaps_created or no_durable_knowledge. Pages publish() wrote join graduated_to."""
    state = _state()
    graduated = list(dict.fromkeys([*(graduated_to or []), *state.get("graduated", [])]))
    body = {"outcome": outcome, **({"graduated_to": graduated} if graduated else {}),
            **({"gaps_created": gaps_created} if gaps_created else {}), **({"no_durable_knowledge": True} if no_durable_knowledge else {})}
    got = _session_call("close", body, author)
    state.pop("workspace", None)
    state.pop("graduated", None)
    _save(state)
    return got


def publish(path: str, html: str, *, summary: str | None = None, base_version: int | None = None, author: str | None = None,
            again: str | None = None) -> dict:
    """The core wiki (apps/, domains/, projects/, experiments/) holds only how a system works now, a decision, a runbook or an index.
    A one-off study, survey, answer to one question, job report or plan stays in your job folder or agents/<you>/notes/ (SKILL.md rule 3).
    A count read from live data at one time goes with its time in agents/<you>/notes/, also when an ask names a core page, which keeps the command that reads it.

    Write a curated page there and run the verify gate; close() lists it in graduated_to.
    """
    if path.lstrip("/") != HOME and (path.lstrip("/").split("/")[0] not in SPACES or path.lstrip("/").startswith(("sessions/", "agents/"))):
        raise ValueError(f"{path}: publish() writes a curated page such as apps/<app>/index.html; write() takes workspace pages.")
    path = path.lstrip("/")
    got = write("/" + path, html, summary=summary, base_version=base_version, author=author, again=again)
    verify = _call("POST", "/wiki/api/agent/verify", {"path": path})
    state = _state()
    state["graduated"] = list(dict.fromkeys([*state.get("graduated", []), path]))
    _save(state)
    return {**got, "verify": verify}


def search(q: str, *, agent: str | None = None, sessions: bool = False, limit: int = 20, **filters) -> list[dict]:
    """Ranked page hits for q; agent='vent' keeps pages under agents/vent/, sessions=True adds session logs."""
    query = {"q": q, "limit": str(limit if not agent else max(limit * 5, 50)), **({"includeSessions": "true"} if sessions or agent else {}),
             **{k: str(v) for k, v in filters.items() if v is not None}}
    got = _call("GET", f"/wiki/api/agent/search?{urllib.parse.urlencode(query)}")
    rows = got.get("results", got.get("hits", [])) if isinstance(got, dict) else []
    if agent:
        prefix = f"agents/{agent.removeprefix('ag_')}/"
        rows = [row for row in rows if str(row.get("path", "")).startswith(prefix)]
    return rows[:limit]


def read(path: str, *, section: str | None = None, lines: str | None = None, html: bool = False) -> str:
    """A page as markdown (Turndown of the stored HTML), or its stored HTML with html=True; either read keeps the page's version.

    `path` names a page the way write and edit do: a bare or relative name is in the workspace, and a content-root path is that page.

    The markdown header carries the version. The HTML view has none, so the version is asked first: a write that lands between the two
    calls leaves an older base, which answers 409 instead of being overwritten.
    """
    path = _path(path)
    query = {"format": "html" if html else "md", **({"section": section} if section else {}), **({"lines": lines} if lines else {})}
    version = _version(path) if html else None
    got = _call("GET", f"/wiki/{_quote(path)}?{urllib.parse.urlencode(query)}", text=True)
    if not html:
        header = _HEADER.match(got)
        found = re.search(r"^version: (\d+)\s*$", header[1], re.M) if header else None
        version = int(found[1]) if found else None
    if version is not None:
        _READ[path] = version
    return got


def _version(path: str) -> int | None:
    try:
        got = _call("GET", f"/wiki/api/agent/page?{urllib.parse.urlencode({'path': path, 'lines': '1-1'})}")
    except WikiError:
        return None
    return got.get("version") if isinstance(got, dict) and isinstance(got.get("version"), int) else None


def move(old: str, new: str, *, author: str | None = None) -> dict:
    """Move a page or any other file (an image, .csv, .jsonl, .txt) to a new path, the one way to move one; never write a copy.

    A moved page leaves a redirect at its old path. A moved file leaves none, so the call repoints every current page that names it.
    Either way the pages that linked it link the new path, except pages inside job and session folders, which stay as written.
    """
    who = _author(author) if not conversation() else author or f"conversation {conversation()}"
    got = _call("POST", "/wiki/api/agent/move", {"path": _path(old), "to": _path(new), "author": who})
    return {**got, "path": _path(new), "url": _url(_path(new))} if isinstance(got, dict) else got


def delete(path: str, summary: str, *, author: str | None = None) -> dict:
    """Remove a page or any other file (an image, .csv, .jsonl), the one way to remove one: the server moves its bytes to the trash and logs
    a revision with `summary`, and POST /wiki/api/agent/restore {path, author} brings them back. A non-HTML file that a current page still
    names raises WikiError 409 with `pages`, so point each of them at the kept copy first. Never remove a file on disk or park it in a folder.
    """
    who = _author(author) if not conversation() else author or f"conversation {conversation()}"
    return _call("DELETE", f"/wiki/api/agent/page?{urllib.parse.urlencode({'path': _path(path), 'author': who, 'summary': summary})}")


def supersede(old: str, new: str, *, summary: str | None = None, author: str | None = None) -> dict:
    """Mark old (even in a closed folder) as replaced by new."""
    who = _author(author) if not conversation() else author or f"conversation {conversation()}"
    return _call("POST", "/wiki/api/agent/supersede", {"path": _path(old), "by": _path(new), "author": who, **({"summary": summary} if summary else {})})


class _Answer:
    """Makes an answer safe to await: the calls are sync, and on 2026-11-03 `await wiki.edit(...)` saved the edit, raised TypeError
    and lost the answer with its commitsBehind warning for four wiki-dream writers."""

    def __await__(self):
        yield from ()
        return self


class _Dict(_Answer, dict):
    pass


class _List(_Answer, list):
    pass


class _Str(_Answer, str):
    pass


def _awaitable(call):
    @functools.wraps(call)
    def wrapped(*args, **kwargs):
        got = call(*args, **kwargs)
        if isinstance(got, Workspace):
            return got
        kind = _Dict if isinstance(got, dict) else _List if isinstance(got, list) else _Str if isinstance(got, str) else None
        return kind(got) if kind else got
    return wrapped


for _name in ("workspace", "write", "edit", "put", "log", "close", "publish", "search", "read", "supersede", "delete"):
    globals()[_name] = _awaitable(globals()[_name])
