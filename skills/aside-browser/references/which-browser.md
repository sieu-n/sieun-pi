# aside-browser: which browser opens a page

Open this file when a page opened in a browser you did not expect, or when you work from the owner's Mac and need how its box tab reaches `localhost`. The Rules section of SKILL.md holds the rules, and this file holds how the pick works and the incidents behind it.

## Social platforms

The box Chrome has no paid proxy, so under owner rule c230 it refuses Instagram, TikTok, YouTube, Facebook, LinkedIn, X, Threads, Douyin, Xiaohongshu, Google search and Bing and their page-code hosts (`packages/sieun-rules/src/platform-hosts.json`, which the kernel guard reads too).
Image and video files on the platforms' CDNs are the one exception, and they load straight from the CDN with no login and no proxy (#dev-app-search-prospect p63 and p65). The host file is a copy of sirocco's `hosts.json`, made by `packages/sieun-rules/scripts/sync-platform-hosts.py`.
`box/platforms.mjs` blocks each such page, redirect, subresource and Node `fetch` and raises an error that names c230 and the crawler API.

## On a Linux box

The default is the box's own headful Chrome.

1. `open_tab(url)` with no `browser` opens the page in the box's Chrome, because every Aside tab renders on the owner's Mac, even in the background.
2. `run(code)` before any tab runs in the box's Chrome, and `openTab('<url>')` inside `run()` picks its browser by that URL in the same way.
3. Our own apps (`localhost`, `127.0.0.1`, `[::1]`, the tailnet), public pages and demo pages such as `http://[::1]:5180` always open on the box, except social platform pages.
4. Only a page that needs one of the owner's logins opens in his Aside: a host in `LOGIN_HOSTS` (Google, GitHub, vendor dashboards, social sites), a mail, ticket or social page, or a non-http URL with a host, such as `chrome-extension://<id>/` (c82, c103).
5. A URL with no host, such as `about:blank`, `data:`, `file:///` or an empty one, opens on the box, and a later `page.goto` in that tab stays on the box. On 11-24 from 08:03 to 08:10 KST two subagents of a us-metal02 job opened `about:blank` in the owner's Aside this way, and one loaded virev.ai/blog there about 10 times with a 390 px resize and scrolling.
6. When the box Chrome cannot start, such as with no `node`, no `box/node_modules` or `ASIDE_BROWSER_BOX=0`, every call that would use it raises an `AsideError` that names the cause (c103, c69).
7. `agent()`, `memory_search()` and the site skill globals (`gmail`, `slack`, `googleDocs` and the rest) run in Aside, because they exist only there.
8. When a box page lands on a sign-in page, the result says so, and only then you open it again with `open_tab(url, browser="aside")`.
9. When an Aside page lands on a sign-in page, `open_tab` says to click its Sign in, Continue or Google button yourself. On 10-19 a job read empty boxes on Cloudflare's sign-in page in Aside and asked the owner to sign in while Aside held his saved login (c129).
10. Google ties a session to the device and revokes it everywhere on first use from another one, which is why the owner's Google cookies never leave Aside. On 10-30 a job copied 33 Google cookies for Search Console from Aside into a us-metal02 Chrome profile, Google cleared them there within seconds, and 16 s later it signed owner-a@example.com and owner-c@example.org out of Aside, which only his passkey could undo.

## On the owner's Mac

The same split holds on the Mac, and the box is us-metal02 (`ASIDE_BROWSER_BOX_HOST`).

1. `open_tab(url)` for a page with no login starts this kernel's box runner on us-metal02 over `ssh -T`, which runs `box.mjs` from `~/.prime/agent/skills/aside-browser/box` there.
2. That runner opens `ssh -D` back to the Mac (`ASIDE_BROWSER_LOOPBACK_HOST`, default `mac`) and sends Chrome's requests through it, so `http://localhost:5180`, `http://[::1]:5180` and `http://cc.localhost:5180` load the Mac's own servers with the Mac's uncommitted edits.
3. The page renders on us-metal02, so it takes no memory in the owner's Aside, and `screenshot()` still writes its PNG on the Mac.
4. A relative path in box code, as in `page.screenshot({path: 'shot.png'})`, lands in `~/work/aside-box/` on us-metal02, or in `~/scratch/aside-box/` where `~/work` is read-only, so give an absolute path in your workspace for a file you keep.

On the Mac, with `ASIDE_BROWSER_BOX=0` every page opens in Aside, and nothing else may open a window there. The same setting on a Linux box makes box calls raise instead.

The skill's own tunnel for a Mac kernel's box tab is the one exception to the SKILL.md rule that a box agent never sends non-login work to the Mac, because only the Mac serves its uncommitted edits.

## Measurements behind the Mac path

- On 2026-10-29 the Mac read unusable from 14:42Z while agents' Aside tabs held 12 of 25 tabs at 4.22 GB (15:06Z) and 16 of 31 at 5.34 GB (15:21Z), nearly all on `localhost:5180` and `:5174`, and at 16:40Z at least 5 of the agents' local-app tabs had no owner record, so no park, job end or sweep could close them.
- A Mac page load takes longer through the box, because each request crosses the ssh tunnel at about 190 ms: on 10-29 the 5174 landing page with 250 resources loaded in 22 s, and staging.virev.ai in 5.7 s.
- Chrome reaches that tunnel through an HTTP/2 proxy in the runner (`box/loopback.mjs`), because Chrome keeps only 6 HTTP/1.1 connections per host. On 11-03 a reload of 5180's /app/inbox, which loads about 875 Vite modules, hydrated in 25 to 40 s over plain SOCKS and in 8 to 16 s through the proxy, measured on the Mac path at box load 200.
- Mac browsers pushed its load to 110 to 170 and froze 5180 on 10-19, which is why SKILL.md keeps Playwright, Puppeteer and Chrome for Testing off the Mac.
- A check of the Mac's 5180 demo page runs in a box tab through this skill as above, and the Chat page from the Mac duty's timing runs in an Aside tab, because every headless browser was removed on 10-27 and nobody adds one back (c177).
- The Whole system duty (d7) counts every Chrome for Testing and chrome-headless-shell on the Mac as `mac_test_browsers` and names the session that started each one.
