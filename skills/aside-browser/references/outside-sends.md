# aside-browser outside sends

Open this file before any send to someone outside and when the send check refused a click. The Rules section of SKILL.md holds the rule itself (c37).

## What the send check refuses

Every REPL call, `run()` and the private `_repl()` alike, passes a send check that refuses these actions:

| Page or call | Refused action |
| --- | --- |
| Webmail page such as Gmail | Send, or a send shortcut such as `Meta+Enter` |
| Support ticket page or contact form | submit, reply or Enter |
| X, LinkedIn, Discord, Facebook, Instagram, Reddit, WhatsApp web, Telegram web, a GitHub page outside `sieu-n`, `virev-ai` and the owner's own `/settings` | post, send or Enter |
| Site skill send calls | `linkedin.sendMessage`, `imessage.send` and the like |
| Support chat widget such as Intercom | any click or typing |
| `agent()` | a task that asks the Aside agent to send or reply to an email, a ticket, or a message on those sites |

A click by coordinates, such as `page.mouse.click(x, y)`, is checked when it runs.
The check reads the element under the point and refuses Send on a webmail page, Send or Submit on a ticket or social page, and a click into a support chat widget's frame.

On a social page the check reads the REPL code itself, so code that pairs a click or `keyboard.press` with Enter or a Send, Submit, Reply or Post word is refused even when the page sends nothing (`_sends` in `src/aside_browser/__init__.py`). On 2026-10-18 the CI GitHub App setup job hit that on `github.com/apps/<app>/installations/new`, a GitHub page outside `sieu-n`, `virev-ai` and `/settings`, and a click on a button picked by a label without those words, such as `getByRole('button', {name: 'Save'})`, or by its id passed.

## What stays allowed

GitHub sign-in pages (`github.com/login`, `/login/oauth`, `/login/device` and `/sessions`) count as no post, so an agent finishes a GitHub sign-in there itself (c4).
Slack stays allowed, because both Slack workspaces are the owner's own.
Each send the check allows or refuses writes one line to the send log, which `board.sends()` reads.

## Steps to send

1. Draft the message.
2. Add a For you todo with the draft, the recipient, and choices such as "Send it" / "Not yet".
3. After the owner approves the todo, pass `owner_ok="<chat id>/<todo id>"` to `run()` or `agent()`.

The check reads the chat's board through `legacy/prime/user-history/src/owner-ok.ts` in the sieun-pi repo.
For a sw factory agent, `<chat id>` is the agent's work thread id or its `ag_` id, and a job passes its agent's id, not its own thread's.
The todo must be checked off and answered by the owner with its first choice or another go.
The check also gets the page URL, so when one todo asks about two sites and the answer splits, as in "no to Kaggle, yes to Reddit", only the site he said yes to passes.
