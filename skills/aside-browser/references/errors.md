# aside-browser errors and Aside REPL gaps

Open this file when a call says "Aside isn't running" or "Profile 0 is not connected", when the Aside REPL lacks a Playwright method, or before a full-page screenshot in the owner's Aside.

Errors raise `AsideError`. For a known mistake, the message ends with an `[aside-browser hint]` line that names the fix.

## Error messages

- "fetch failed: other side closed" followed by "Aside isn't running on this machine" after a call of 120 s means the call ran past Aside's 120 s limit per call, and Aside is still up. Between 13:23Z on 10-27 and 23:44Z the 5180 jobs read it 104 times while Aside had run for 9 days and its daemon for 43 h, so `run()` now names the limit instead. The 120 s rule in SKILL.md is the fix.
- "Failed to request daemon auth challenge: fetch failed" followed by "Aside isn't running on this machine" means Aside is down on the owner's MacBook, as from 11-18 to 11-20 after a reboot. `run()` then starts Aside hidden with sieun-pi `deploy/mac/aside-start-hidden`, which leaves his frontmost app as it is, and repeats the call once, and the box's `aside` CLI does the same. The SKILL.md rule on a down Aside has the commands to start it by hand, and `open -a Aside` is out because it brings Aside to the front of his screen (c103).
- "Profile 0 is not connected to the daemon" means the owner's Aside has no open window, because the profile's bridge needs one, so it comes back only when he opens a window. On 2026-10-22 he closed his last window at 01:08Z and a job blamed its own 1 MB upload.

## Playwright methods the Aside REPL lacks

| Missing | Use |
| --- | --- |
| `page.waitForTimeout(ms)` | `await sleep(ms)` |
| `page.setViewportSize()` | none, because the tab is the user's real window; read `page.viewportSize()` |
| `page.textContent(sel)`, `page.hover(sel)` and other page shortcuts | `page.locator(sel).textContent()` and so on |
| `locator.allInnerTexts()` | `locator.evaluateAll(els => els.map(e => e.innerText))` |
| `locator.getByRole()` | `page.getByRole(role, {name})` |
| `page.waitForFunction()` | poll `page.evaluate(...)` with `await sleep(200)` |
| `page.waitForNavigation()` | `page.waitForURL(...)` or `page.waitForLoadState()` |
| `page.context()` | none; use `openTab(url)` |

## Full-page screenshots in Aside

In the owner's Aside, `screenshot(path, full_page=True)` and `page.screenshot({fullPage: true})` return an image of the full page height that repeats the first viewport. On 2026-10-08 a 2101 px static page came back as its first 900 px three times. To capture a page taller than the window there, scroll with `window.scrollTo` in `innerHeight` steps, take a viewport screenshot at each step, paste each tile into one image at `scrollY * devicePixelRatio`, and crop to the element you want.

## Aside sessions outside the chat list

`aside exec` sessions do not show in the chat list, so control them with `aside session list|resume|stop <id>`.
