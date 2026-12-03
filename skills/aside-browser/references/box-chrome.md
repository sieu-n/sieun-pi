# aside-browser: the box Chrome

Open this file for what differs in a box tab, the shared disk cache, `ASIDE_BOX_IMAGES=0`, repo Playwright specs and script browsers.

## What a box tab is

- Box tabs have targetIds `box-1`, `box-2` and so on, and they close when your kernel exits.
- Each box browser is a separate Chrome with its own display and profile, so any number of agents can run one at once, and none of them sees another's cookies or tabs.
- In a box tab, `snapshot()` returns Playwright's full AI snapshot with `[ref=eN]` ids, `annotatedScreenshot` has no ref boxes, and `page.setViewportSize()` works.
- The box runner is a child process of your kernel, so it sees the files and network your kernel sees, and its `fs` reads and writes the same files as the kernel's own `open()`.

## Disk cache

Every box Chrome on a host shares one disk cache in `~/.cache/aside-box/http/` (`box/http-cache.mjs`) for SvelteKit's `/_app/immutable/` files, kept a week, and for whole 200 answers of `https://staging.virev.ai/api/img` and `https://staging.virev.ai/api/logo/`, kept for their own max-age, so a new box Chrome fetches each of them once.
A busy 202 answer of staging `/api/img` stays for its own Retry-After, so a page loaded again inside that wait does not ask again.
Ranges, every other no-store answer, errors, pages and every other URL still go to the network.
On 11-07 box Chromes fetched staging's immutable files 3,550 times in one hour and asked its /api/img 16,720 times for 8,121 URLs, and each fetch is a billed Vercel request.

## Runs with no pictures

A run that only reads data or times things sets `ASIDE_BOX_IMAGES=0` in the environment of `node box.mjs`, or in `os.environ` before the kernel's first box call, and its box Chrome then answers `/api/img` on staging, virev.ai and `localhost:5174` with a 204 and no body, so the app draws its fallback and Vercel bills no call.
Pictures stay on by default, because a walk screenshot is a visual review.

## Repo specs and script browsers

- Repo Playwright specs and shot scripts on a box launch their own headful Chrome on a fresh Xvfb display, as the repo's `playwright.config.ts` files and `auto-sns-agent/packages/config/box-browser.mjs` set up.
- A script browser, such as a rig that loads an unpacked extension into a persistent profile, runs on us-metal02 and never on the Mac: copy the files with `scp` or `rsync`, then run it with `ssh us-metal02`, which loads `playwright-core` from `~/.prime/agent/skills/aside-browser/box/node_modules` with the `no-netlink-chromium.py` wrapper there.
