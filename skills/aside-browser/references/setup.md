# aside-browser setup and tests

Open this file when the box runner or the Aside MCP server is not installed, when a call's output starts with `[aside-browser fallback]`, or when you change the skill's code and run its tests.

## Setup on a Linux box

1. Install the box runner once with `cd skills/aside-browser/box && npm ci`, which needs `node`.
2. Chrome comes from `/usr/bin/google-chrome`, or Playwright's Chromium in `~/.cache/ms-playwright` when that is missing, and `BOX_CHROME` names another binary.
3. Xvfb comes from `~/.local/opt/xvfb` as `deploy/linux/README.md` (Tools, steps 3 and 4) unpacks it, or `Xvfb` on `PATH`, or `BOX_XVFB`. Without Xvfb the runner exits with an error, because no agent browser runs headless (c177).

## Setup for the owner's Aside

These steps apply on the Mac, and on a box for pages that need his login.

1. Install Aside and its CLI, and keep Aside.app running.
2. Check the signed-in account with `aside account status`, because a profile may not be signed in.
3. Add an `aside` stdio MCP server to the Prime Agent profile with `command: aside`, `args: [mcp]` and `callTimeoutMs: 130000`.
4. Put the CLI on the MCP process's `PATH`, or use its absolute path as the MCP command.
5. Start a new session or run `/reload`, because Prime Agent reads MCP settings only then.
6. Check access with `await aside_browser.tabs(browser="aside")`.

Without the MCP server, each call runs the one-shot CLI, and its output starts with `[aside-browser fallback]`.
The fallback keeps no state between calls, so multi-step tab work needs the MCP server.
The fallback looks for the CLI at `ASIDE_CLI`, then `aside` on `PATH`, then `~/.local/bin/aside`, so set `ASIDE_CLI` before the skill loads.

## Why Aside runs only on the Mac

Aside has no Linux build, because aside.com/download offers only macOS and Windows and docs.aside.com/help/get-started names macOS 15.0 or later (checked 2026-10-27), and the Linux `aside` CLI only reaches a running Aside elsewhere.
So the owner picked this split on 2026-10-27 (msg mvqbc3ep): his Aside on the Mac for pages that need his login, and the box's headful Chrome for pages with no login, such as local frontend checks.

## Tests

From the sieun-pi repository root, `uv run python -m unittest discover -s skills/aside-browser/tests -v` runs the offline tests with a fake MCP server, plus six box tests when the runner is installed. They serve a page on 127.0.0.1 and drive it, check that a second `open_tab()` replaces the first unless `keep=True`, check that a turn-end close from another process and `walk()` stop the box Chrome, and check that Chrome runs headful on its own Xvfb display that a SIGKILL of the runner leaves no Xvfb or Chrome behind, and that a runner whose kernel stops its pings exits with its Xvfb and Chrome. One more test runs the Mac's path, a runner over ssh and a page through `ssh -D`, with localhost as both hosts when `ssh localhost` works.

Each box test file runs on its own with `node --test --test-force-exit --test-isolation=none <file>`.

| File | What it checks |
| --- | --- |
| `skills/aside-browser/box/http-cache.test.mjs` | It starts the runner twice against a local page and checks that the second start takes the page's immutable file from the disk cache, then drives `http-cache.mjs` with a fake Chrome to check which /api/img and /api/logo answers it keeps. |
| `skills/aside-browser/box/platforms.test.mjs` | It maps every host to a local server and checks that the runner refuses platform pages on goto, after a redirect and as subresources under c230 while a normal page and CDN media files on Instagram, Facebook and TikTok load. |
| `skills/aside-browser/box/leave.test.mjs` | It drives `leave.mjs` with a fake page to check that a box tab's `page.goto` and `page.reload` wait for the page's unanswered Convex writes and stop waiting once its Convex socket closes or the e2e write guard dropped a write. |
