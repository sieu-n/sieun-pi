# pi-history

pi-history keeps a full-text index of every Prime and Pi session transcript on one box and answers searches on a unix socket.
The contract between its parts is `~/work/chat-history-search/API.md` on us-metal02.
Each box runs its own copy over its own files, and a search on one box asks the other box's copy through prime-relay.

## What it indexes

The indexer reads every file named `<uuid>.jsonl` or `<prefix>_<uuid>.jsonl` under `~/.prime/agent/sessions`, `~/.prime/agent/session-artifacts` and `~/.prime/agent/pi-sessions`.
`src/core/extract.ts` turns each line into docs of eight kinds: user, assistant, thinking, tool_call, tool_result, agent_message, notice and summary.
It skips base64 images, thinking signatures, the `details` copy of tool output, bookkeeping entries and the custom messages in its `BOILERPLATE` list.
Tool results stay whole.
A chat named in settings.json `excludeToolOutput.chats` keeps no tool_call or tool_result docs, for its root, its root jobs in chat-jobs.json and every subagent under them.
The code holds no default list, and `[]` names no chat.
While `excludeToolOutput` is missing or malformed the indexer adds nothing, logs the reason once and shows it as `policyError` in `GET /v1/status`.
On each start and each sweep the indexer reads chat-jobs.json again and drops the tool docs of any root that has joined an excluded chat.
A search of pi-host's durable index leaves out the tool-result and assistant entries of every thread in the chat's `private-tool-threads.json`, the threads of each agent flagged `privateTools`, because pi-host writes a tool call's arguments into its assistant entry.
The settings key `privateToolThreads` moves that file from `~/.pi/agent/chat/private-tool-threads.json`.
While the file is missing or torn a search still answers, and each box's state and the search_history header carry a warning that private tool rows may show.
The FTS5 table `fts` indexes `text` and `kind`, so a search can leave out thinking with `NOT kind : "thinking"` and count hits without reading `docs`.

## How it follows the files

1. On start the indexer walks the three folders and indexes the newest files first.
2. Each file keeps `indexed_to`, the byte after its last indexed newline, so a half-written line waits for the next pass.
3. A file that shrinks below `indexed_to`, or whose byte before `indexed_to` is no longer a newline, was rewritten, so the indexer drops its docs and reads it again.
4. One step reads up to 1 MB of one file during backfill and 256 KB while tailing and writes its docs and the new `indexed_to` in one transaction, so a crash resumes where the last commit ended.
   While tailing, a file with more to read goes to the back of the queue after each step, so one big append does not hold the others.
5. On Linux it watches each folder that changed in the last two days with `fs.watch`, and on macOS it watches each tree with one FSEvents stream.
6. A stat sweep every 30 s catches whatever the watchers miss.

## Run it

```sh
node src/main.ts [--db <path>] [--socket <path>] [--dir <folder> ...]
```

The database defaults to `~/.local/state/pi-history/history.db` on Linux and `~/Library/Application Support/pi-history/history.db` on macOS.
The socket defaults to `$XDG_RUNTIME_DIR/pi-history/history.sock` on Linux and `~/.local/state/pi-history/history.sock` on macOS, and `PI_HISTORY_SOCKET` overrides it.
It runs on plain `node` 26 with only `node:` builtins, so a box needs no `npm install`.
`GET /v1/status` on the socket reports files, docs, bytes indexed, backfill percent, the newest entry, index lag p50 and p99 and the database size.

## Install

```sh
node packages/pi-history/install.mjs --ref <sha>                     # us-metal02, the Komodo container box-sieun-pi-pi-history-1
node packages/pi-history/install.mjs --ref <sha> --ssh <user@mac>    # the Mac, launchd agent com.sieun.pi-history
```

`install.mjs` exports the package and `utils/http1-fetch` at the commit into `~/.local/share/pi-history/release-<sha>`, runs `npm ci` in `utils/http1-fetch` there and points `current` at the package in it.
On the Mac it writes the plist from `deploy/` and restarts the launchd agent.
On us-metal02 the `pi-history` service of the Komodo Stack `box-sieun-pi` (auto-sns-agent `apps/infra/box/compose.sieun-pi.yml`) runs `current`, so the install runs `docker restart box-sieun-pi-pi-history-1`.

## Tests

```sh
node --import tsx --test --test-force-exit test/*.test.ts
```
