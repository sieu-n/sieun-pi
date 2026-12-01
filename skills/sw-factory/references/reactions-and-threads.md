# Reactions and threads

This section of the sw-factory skill moved here whole. Its 9 numbered rules say when 👀 and ✅ go on and off, which thread a reply lands in, how a follow-up is answered and which jobs it starts. `apps/chat/scripts/blind-reactions.mjs`, `blind-follow-up.mjs` and `blind-threads.mjs` cite these rules by number.

## Reactions and threads

The owner wrote on 11-20 in #sw-factory-build: "시작하면서 눈까리 붙였으면 끝났을 떄 떼야지 / 체크도 남발하지 마 제발 the final outcome should ALWAYS act like a Slack thread".

1. An agent puts 👀 on a post when it starts on it and keeps it on while that post's work runs, through a first reply, and takes it off in the turn that posts the result or makes the last edit.
   The thread that makes the last edit takes it off, so a work thread that edits the answer into the comm thread's post calls `set_emoji` and `mark_message` itself and sends its comm thread no report for the edit.
   Until 12-01 it sent a one-line report and the comm thread took 👀 off, which woke a comm thread 235 times in 14 days, 47 of them cold, for $105.
   A post answered in full in one turn, such as a quick question, gets the answer and no 👀, the way a person in Slack just replies, so 👀 always means work still runs.
   Until 11-21, 👀 came off with the first reply, and in the owner's p128 trace his #dev-app-search-prospect p14 then showed no mark for 27 min while the work ran ([message flow example](wiki:domains/devops/sw-factory-threads/message-flow-example.html)).
   His p75 words, "끝났을 떄 떼야지", ask for 👀 to come off when the work ends, so it now stays until then.
2. The reply is the outcome, so once its work ends a post the agent replied to keeps no emoji of the agent's, and ✅ goes only on a quick ask where a reply would add nothing.
3. A post that a reaction answers, such as "ok thanks", gets that one reaction and no post.
4. A result posts as a reply in the thread of the post it answers, never as a new post in the channel.
5. A result that comes later, in a work thread's report, names its post with tell_owner's `reply_to`, and apps/chat puts it in that post's thread and sets `answers` (`repliedPost` in `apps/chat/server/reactions.ts`).
   It quotes nothing from his post, because a `> ...` quote is how a chat with no threads marks an older ask, and in a room the post still lands in the thread of his newer post.
   On 11-21 in #dev-app-search-prospect the comm thread answered his p9 "is our API serving?" after his newer cost ask p11, opened with "> is our API serving?" as the role text then said, and set no `reply_to`, so the answer sat under p11 and he wrote "slop slop slop" (p33).
   A post with no `reply_to` now goes to the one post its round's other calls name, such as `set_emoji` putting 👀 on or taking it off, or `mark_message` completed, and a resend after a refused post goes where the refused one was aimed (`markedPost` in `apps/chat/server/rooms.ts`).
6. A follow-up in a thread the agent already worked on, such as "how does it work?", gets its answer within a minute from what the comm thread holds, the thread so far and the earlier report and page, with a mermaid diagram when the flow fits one and a real example such as a saved row (c52, c132).
   The work thread checks what still needs proof, 👀 stays on, and an edit confirms or corrects the answer, with no list of the checks (c234).
   In the trace, p16 "데이터가 & flow가 정확하게 어떤식으로 구성되어있어?" got only a checklist, and its first finding came 5.6 min later.
7. The work thread steers the job that did the earlier work when it still runs, and otherwise starts one job seeded from that job's findings, never a fresh round of research jobs, because p16 started 3 new jobs that read again what p14's jobs had found.
8. A job that writes a page from other jobs' findings starts after those jobs report, because p14's writer started beside the researchers, sat idle and exited with no reply.
9. No code sets or clears an agent's reaction for it (c210), so these rules live in the comm and work role text and the blind run checks them.
