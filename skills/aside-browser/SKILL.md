---
name: aside-browser
description: "The browser for any web page task: open, read, click, fill, scrape, or screenshot sites and our own apps. Every page that needs no login opens in a headful Chrome on a Linux box, also for a job on the owner's Mac, and only a site that needs his login opens in his Aside on the Mac."
---

# aside-browser

Open a page with `await aside_browser.open_tab(url)`, then read it with `await aside_browser.snapshot()` and drive it with `await aside_browser("<Playwright-style JS>")`.
On a Linux box these calls drive a headful Google Chrome on that box, one per kernel on its own Xvfb display with its own profile, and all three go away when the kernel exits.
A kernel on the Mac drives a box Chrome on us-metal02 over ssh, which still loads the Mac's own dev servers, such as `localhost:5180`.
The owner's Aside browser on his Mac is only for a site that needs one of his logins (his split, msg mvqbc3ep).
Both browsers take the same Playwright-style REPL globals, so the same code runs in either.
After the rules, this file has the sections Calls, Tabs, Reading a page, Site skills built into Aside and Reference files.

## Rules

- Never install Aside on a box or add a headless browser in place of the box Chrome (c177).
- Use no other browser automation, such as a CLI that launches a browser of its own. If a skill, playbook or memory names another browser tool, or sends a box agent to Aside for a page that needs no login, change that text.
- The box Chrome refuses Instagram, TikTok, YouTube, Facebook, LinkedIn, X, Threads, Douyin, Xiaohongshu, Google search and Bing pages with an error that names c230. The kernel refuses a direct `httpx`, `requests`, `urllib`, curl, wget or yt-dlp read of them too (`packages/sieun-rules/src/platform-hosts.json`). Read such a page through the crawler API, `https://crawler.virev.ai/api/live/<platform>/<operation>` or `/api/crawl/fetch`, and never route around the refusal. Image and video files on the platforms' CDNs are the one exception, and company sites are no platform (c272).
- Only a page that needs one of the owner's logins opens in his Aside (c82, c103). `open_tab(url)` picks the browser by URL, and you pass `browser="aside"` only after a box page landed on a sign-in page.
- On an Aside sign-in page, click its Sign in, Continue or Google button yourself before you decide no login is saved, because Chrome hides the owner's saved email and password from scripts and snapshots until a real click (c129).
- Never copy the owner's Google cookies out of Aside into a box Chrome or any other browser, even under c169, because Google revokes the session everywhere on first use. Google-signed-in work stays in Aside, or the box signs in to Google on its own.
- When the box Chrome cannot start, the call raises an `AsideError` that names the cause, and nothing falls back to the owner's Aside (c103, c69). Fix the cause with `references/setup.md`.
- Never quit, restart or open Aside windows on his Mac, and never run `open -a Aside` (c103). When Aside is down, start it with `aside --start-hidden` on a box or `/bin/sh ~/.local/bin/aside-start-hidden` on the Mac.
- An agent on the Mac never launches a Playwright, Puppeteer or Chrome for Testing browser there, headless included. A script browser runs on us-metal02, as `references/box-chrome.md` says.
- A box agent never sends non-login work to the Mac, so it never runs Playwright, a screenshot script or cua-driver over `ssh mac`, and never tunnels a Mac port to look at a page the box can serve itself.
- An email, a vendor ticket reply, or a message or post to someone outside goes out only after the owner approves it on a For you todo (c37). Every REPL call passes a send check that refuses it without `owner_ok="<chat id>/<todo id>"`. Read `references/outside-sends.md` before any send and when the check refuses a click. Reading mail and filling a reply or compose box stay allowed.
- Open tabs only through this skill, because a raw `aside repl` or `mcp.call_tool("aside", ...)` call records nothing, so the end of the job's turn does not close its tabs.
- Never call `page.close()`, and never loop over `tabs` to close them. `close_tab()` refuses a tab this session did not open, and `force=True` is only for a tab the user asked you to close.
- Each REPL call times out after 120 s. A call that polls or waits for a page keeps its own timeout well under 120 s and repeats from Python, and a long multi-step task goes to `agent()`.
- A run that only reads data or times things sets `ASIDE_BOX_IMAGES=0` in `os.environ` before the kernel's first box call, so Vercel bills no `/api/img` call (`references/box-chrome.md`).

## Calls

```python
await aside_browser("return await page.title()")   # run REPL JS; `return value` prints it (`aside guide repl`)
await aside_browser.tabs()                       # [{targetId, active, title, url, owned, browser}]; on a box only its own tabs
await aside_browser.tabs(browser="aside")        # the owner's Aside tabs, only when the task is about one of them
await aside_browser.open_tab(url)                # sets `page`; replaces this session's earlier tab; the box's Chrome unless the URL needs a login
await aside_browser.open_tab(url, keep=True)     # also keep this session's earlier tabs open, such as for a side-by-side compare
await aside_browser.open_tab(url, browser="aside")  # only for a page that needs the owner's login, such as a box page that hit a sign-in
await aside_browser.attach(target_id=None)       # reuse a tab the user has open (None = active tab); not owned
await aside_browser.snapshot(interactive=True)   # a11y tree with [ref=eN]; then page.locator('eN').click()
await aside_browser.screenshot('/abs/path.png', full_page=False, annotated=False)  # copies the PNG out of the sandbox
await aside_browser.close_tab()                  # current tab, only if this session opened it
await aside_browser.close_tab(target_id)         # one owned tab; force=True closes any tab
await aside_browser.close_own_tabs()             # every tab this session opened, Aside and box, and stops its box Chrome
await aside_browser.stop_box()                   # stop this session's box Chrome: all box tabs, the context and its cookies
async with aside_browser.walk():                 # closes every tab opened inside the block when it ends, even on an error
    ...
await aside_browser.owned_tabs()                 # open tabs this session opened
await aside_browser.sweep_stale_tabs()           # close Aside tabs whose agent kernel has exited
await aside_browser.agent("Find the unread Slack message from Alex")   # delegate to the Aside agent; returns session_id
await aside_browser.agent("continue", session_id="...")
await aside_browser.memory_search("what does the user work on")
```

`await aside_browser(code)` is `run(code, title="aside repl", wrap=True, force=False, owner_ok=None)`.

- Each call runs inside an async function, so the next call can reuse a `const` or `let` name.
- `page`, `tabs` and the other REPL globals persist between calls.
- To keep a value for a later call, set `globalThis.name = value`.
- `wrap=False` runs the code in the REPL's shared top-level scope.
- Errors raise `AsideError`, and for a known mistake the message ends with an `[aside-browser hint]` line that names the fix.

## Tabs

- The user and other agents share the browser, so use `attach()` only when the task is about a page the user already has open. Otherwise open your own tab with `open_tab()`, and call `close_own_tabs()` when done.
- `open_tab()` closes this session's earlier tabs in the same browser, so pass `keep=True` only when you need two pages open at once.
- Go to another page in your tab with `page.goto(url)` when you can, instead of opening a new one.
- A job's tabs close when its turn ends, Aside and box alike.
- A top-level chat's box Chrome stops at each turn end too, and the next box call starts a new Chrome with no tab and no cookies and says so. Its Aside tabs stay open, so it closes them with `close_own_tabs()` when the owner is done.
- A job's Aside tab on a local app, such as `http://[::1]:5180`, closes after 120 s with no aside_browser call. The next call opens its last URL again and prints a line that says so, and you redo the clicks, scroll and typed text from before that line.
- Wrap a walk in `async with aside_browser.walk():` to close its tabs when the block ends, even on an error.

## Reading a page

- Read pages with `snapshot()`, not `page.content()`.
- Pass a ref from the latest snapshot as `page.locator('e12')`, never inside a CSS selector, because each new snapshot invalidates the old refs.
- Page globals such as `document`, `window` and `location` do not exist in the REPL, so read them with `await page.evaluate(() => document.title)`.
- REPL helpers such as `sleep` and `page` do not exist inside `page.evaluate`, so wait there with `await new Promise(r => setTimeout(r, ms))`.
- Screenshots are in device pixels, so read the viewport size and device pixel ratio before you crop for `attach_image`.
- The REPL's `fs` in a box tab is the box's file system, us-metal02's for a Mac kernel, and in Aside it reaches only the Aside session directory. Pass files back through `screenshot()`, which writes to any local path, or through the call's output.

## Site skills built into Aside

Gmail, Slack, Notion, Google Docs, Sheets and Search, YouTube, LinkedIn and iMessage have REPL globals (`gmail`, `slack`, `notion`, ...) that often work without a tab.
Before you drive one of these sites by hand, read its site skill with `aside skills list` and `aside skills show google-gmail`, then call the documented global inside `await aside_browser("...")`.
For a multi-step task on these sites, `agent()` usually costs less, because it has the same skills and the user's memory.

## Reference files

- Open `references/setup.md` when the box runner or the Aside MCP server is not installed, when output starts with `[aside-browser fallback]`, or when you change this skill's code and run its tests.
- Open `references/errors.md` when a call says "Aside isn't running" or "Profile 0 is not connected", when the Aside REPL lacks a Playwright method, or before a full-page screenshot in Aside.
- Open `references/tabs.md` when a tab closed that you still needed, stayed open with no owner, or you change how tab records and sweeps work.
- Open `references/outside-sends.md` before any send to someone outside, for what the send check refuses and the steps to send with the owner's ok.
- Open `references/which-browser.md` when a page opened in a browser you did not expect, or you work from the owner's Mac and need how its box tab reaches `localhost`.
- Open `references/box-chrome.md` for what differs in a box tab, the shared disk cache, `ASIDE_BOX_IMAGES=0`, repo Playwright specs and script browsers.
