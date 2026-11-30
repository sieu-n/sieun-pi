# aside-browser tab ownership

Open this file when a tab closed that you still needed, when a tab stayed open with no owner, or when you change how tab records and sweeps work. The rules an agent follows are in SKILL.md under Rules and Tabs, and this file says how each one works and where it came from.

## Records

A tab belongs to the session that opened it with `open_tab()`, or with `openTab()` inside `run()`.
Every tab a call opens, by `openTab()`, a click or any other way, is recorded as this session's, so the end of the job's turn closes it.
The module records owned Aside tabs, with the kernel's pid, in one file per session under `~/.local/state/aside-browser/owners` (`ASIDE_BROWSER_STATE`), so the record survives a kernel restart.
Tabs the owner opened have no record, so no sweep or close touches them.

## One tab per job

`open_tab()` closes this session's earlier tabs in the same browser, so a job holds one tab at a time. On 2026-10-28 jobs held up to 4 Aside tabs each, and 36 tabs used 8.3 GB on the owner's Mac.

In the box, `page.goto` and `page.reload` first wait until the page's Convex writes have their answers (`box/leave.mjs`), and the wait ends at once when the page has no open Convex socket.

## What closes a tab

- A job's tabs close when its turn ends, Aside and box alike, because sieun-rules' `aside-tabs.ts` runs `close_own_tabs()` for any subagent session at `agent_end`. On 2026-10-29 the kernels of finished jobs stayed alive, and 15 of the 17 tabs in the owner's Aside belonged to jobs that had ended their turn.
- A top-level chat's box Chrome stops at each turn end too, through `stop_box()`, because it renders on a hidden display that nobody looks at. On 11-02 walk orgs read 41 GB of staging Convex in reruns of pages left open after walks. The close runs in another process, so the box runner's pid sits in a `.box` record beside the tab record, and the next box call in the kernel starts a new Chrome with no tab and no cookies and says so.
- A box Chrome that a `walk()` block started stops with the block, cookies included.
- A top-level chat keeps its Aside tabs after its turn ends, so it can leave a page open for the owner.
- A job's Aside tab on a local app closes after 120 s with no aside_browser call, while a top-level chat's tabs and the tab the Aside window shows stay open.
- `open_tab()` and `tabs()` also close the Aside tabs of any agent kernel on this host that has exited.
- `run()` refuses code that loops over `tabs` and closes them.

## Closes that Aside does not finish

- In Aside, `closeTab()` of a tab that another REPL session opened only drops it from your session and leaves it open, and every kernel has its own session. The module's closes check the tab list afterwards and send Page.close to a tab that is still there, and a sweep keeps the record of a tab that did not close. Before 2026-10-28 sweeps dropped the records and left 25 job tabs open with no owner.
- Aside leaves a tab out of its tab list until the tab's first page loads, and another REPL session cannot attach it then, so a close keeps the record of such a tab for 15 min after it opened and a later close or idle close takes it. Before 2026-10-29 closes dropped those records, and four 5180 tabs that loaded slowly under the Mac's load stayed open with no owner.
