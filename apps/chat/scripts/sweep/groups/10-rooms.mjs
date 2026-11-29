// Sweep group 10-rooms: the sidebar, rooms and threads, clicked the way the owner does.
// 1. Opens channels and DMs from the sidebar rows (GET /api/c/:id, /items; POST /read, which the front refuses outside the fixture).
// 2. Opens thread replies from the thread pills of those rooms (GET /api/c/:id/replies/:root).
// 3. Scrolls up for older messages with the wheel (GET /api/c/:id/items?before=).
// 4. Opens the Channels menu's Archived channels list (GET /api/rooms?archived=1) and reloads the page twice (GET /api/rooms).
// 5. In the fixture room: marks a post unread and reads it again (POST /read), reacts and takes the reaction off (POST reactions),
//    sends (POST /send), attaches a small image (POST /api/uploads), and adds and removes the fixture agent (POST /api/rooms/:id/members).
//    The fixture agent is in the room only between an add and its remove, and no send happens while it is there.
// 6. Opens the fixture DM, its Conversation actions > Open agent, and renames the agent there and back (PATCH /api/c/<fixture DM>).
// Each part counts its own calls from the page's requests and stops at ctx.reps, or when the screen has nothing more to give.
const MAIN_FEED = "[data-testid=timeline]:not([data-testid=thread-pane] *)";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

export default async function run(ctx) {
  const { page, fixture, settle, go, mark, reps } = ctx;
  const counts = {};
  const kinds = [
    ["rooms", "GET", /^\/api\/rooms$/],
    ["header", "GET", /^\/api\/c\/[^/]+$/],
    ["items", "GET", /^\/api\/c\/[^/]+\/items$/],
    ["older", "GET", /^\/api\/c\/[^/]+\/items$/, q => q.has("before")],
    ["replies", "GET", /^\/api\/c\/[^/]+\/replies\/[^/]+$/],
    ["read", "POST", /^\/api\/c\/[^/]+\/read$/],
    ["patch", "PATCH", /^\/api\/c\/[^/]+$/],
    ["members", "POST", /^\/api\/rooms\/[^/]+\/members$/],
    ["react", "POST", /^\/api\/c\/[^/]+\/posts\/[^/]+\/reactions$/],
    ["send", "POST", /^\/api\/c\/[^/]+\/send$/],
    ["upload", "POST", /^\/api\/uploads$/],
  ];
  const onRequest = req => {
    const url = new URL(req.url());
    for (const [name, method, re, test] of kinds) if (req.method() === method && re.test(url.pathname) && (!test || test(url.searchParams))) counts[name] = (counts[name] ?? 0) + 1;
  };
  page.on("request", onRequest);
  const n = name => counts[name] ?? 0;
  const failures = [];
  const part = async (name, fn) => {
    mark(`10-rooms:${name}`);
    try {
      await fn();
    } catch (error) {
      failures.push(`${name}: ${String(error?.message ?? error).split("\n")[0]}`);
      console.error(`10-rooms ${name} failed: ${error?.stack ?? error}`);
    }
  };
  const quiet = () => settle(600, 10000);
  /** Waits for the page's own call that matches, after `act` starts it. */
  const answered = (method, re, act, timeout = 15000) =>
    Promise.all([page.waitForResponse(r => r.request().method() === method && re.test(new URL(r.url()).pathname), { timeout }), act()]).then(([r]) => r);
  const room = fixture.room;
  const roomRe = id => new RegExp(`^/api/c/${id}`);

  const deep = [];
  /** Scrolls the open room up with the wheel, as the owner does, until it shows its start or reps older pages came; true when one came. */
  const scrollOlder = async () => {
    const before = n("older");
    const feed = page.locator(MAIN_FEED).first();
    const box = await feed.boundingBox();
    if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let k = 0, still = 0; k < 120 && n("older") < reps && still < 8; k++) {
      const had = n("older");
      await page.mouse.wheel(0, -3000);
      await page.waitForTimeout(250);
      const button = feed.getByRole("button", { name: "Load older messages" });
      if (await button.isVisible().catch(() => false)) await button.click();
      const start = await feed.evaluate(el => el.scrollTop === 0 && !!el.querySelector("[data-testid=channel-intro],[data-testid=dm-intro]"));
      if (start) break;
      still = n("older") > had ? 0 : still + 1;
    }
    await quiet();
    return n("older") > before;
  };

  try {
    await part("sidebar", async () => {
      const rows = async prefix =>
        page.locator(`[data-testid=sidebar] a[data-sidebar-row][href^="#/c/${prefix}"]`).evaluateAll((els, skip) => els.map(e => e.getAttribute("href")).filter(h => !skip.some(s => h.includes(s))), [fixture.dm, room]);
      const channels = [...new Set(await rows("ch_"))];
      const dms = [...new Set(await rows("dm_"))];
      console.error(`10-rooms sidebar: ${channels.length} channels, ${dms.length} DMs`);
      if (!channels.length && !dms.length) throw new Error("no sidebar rows");
      let threads = 0;
      for (let i = 0; i < Math.max(reps, 1) * 2; i++) {
        const href = (i % 2 === 0 ? channels : dms)[Math.floor(i / 2) % Math.max((i % 2 === 0 ? channels : dms).length, 1)] ?? channels[i % channels.length] ?? dms[i % dms.length];
        await page.locator(`[data-testid=sidebar] a[data-sidebar-row][href="${href}"]`).first().click();
        await page.locator(MAIN_FEED).first().waitFor({ timeout: 15000 });
        await quiet();
        // A thread pill of this room, the newest one on screen, when the room has one.
        if (threads < reps) {
          const pills = page.locator(`${MAIN_FEED} [data-thread-pill]`);
          const count = await pills.count();
          if (count) {
            await pills.nth(count - 1 - (threads % Math.min(count, 3))).click();
            await page.locator("[data-testid=thread-pane]").first().waitFor({ timeout: 15000 });
            await quiet();
            threads += 1;
          }
        }
        if (n("older") < reps && (await scrollOlder())) deep.push(href);
      }
      console.error(`10-rooms sidebar done: threads ${threads}, older ${n("older")} in ${JSON.stringify(deep)}`);
    });

    await part("threads-more", async () => {
      // More thread opens from the rooms that have pills, when the first loop met fewer than reps.
      const channels = await page.locator(`[data-testid=sidebar] a[data-sidebar-row][href^="#/c/ch_"]`).evaluateAll(els => els.map(e => e.getAttribute("href")));
      for (let i = 0; n("replies") < reps && i < channels.length; i++) {
        await page.locator(`[data-testid=sidebar] a[data-sidebar-row][href="${channels[i]}"]`).first().click();
        await page.locator(MAIN_FEED).first().waitFor({ timeout: 15000 });
        await quiet();
        const pills = page.locator(`${MAIN_FEED} [data-thread-pill]`);
        const count = await pills.count();
        for (let k = 0; k < Math.min(count, 3) && n("replies") < reps; k++) {
          await pills.nth(count - 1 - k).click();
          await page.locator("[data-testid=thread-pane]").first().waitFor({ timeout: 15000 });
          await quiet();
        }
      }
    });

    await part("older-again", async () => {
      // Only a few of his rooms reach past one page, so it opens those again, each after another room, and scrolls them up again.
      const rows = await page.locator(`[data-testid=sidebar] a[data-sidebar-row][href^="#/c/"]`).evaluateAll(els => els.map(e => e.getAttribute("href")));
      const other = rows.find(h => !deep.includes(h));
      for (let i = 0; n("older") < reps && deep.length && i < reps; i++) {
        if (other) await page.locator(`[data-testid=sidebar] a[data-sidebar-row][href="${other}"]`).first().click();
        await quiet();
        await page.locator(`[data-testid=sidebar] a[data-sidebar-row][href="${deep[i % deep.length]}"]`).first().click();
        await page.locator(MAIN_FEED).first().waitFor({ timeout: 15000 });
        await quiet();
        await scrollOlder();
      }
    });

    await part("archived-list", async () => {
      for (let i = 0; i < reps; i++) {
        const section = page.locator("[data-testid=sidebar] section[data-section=channels]").first();
        await section.hover();
        await section.getByRole("button", { name: "Channels options" }).first().click();
        await page.getByRole("menuitem", { name: "Archived channels" }).click();
        await page.getByRole("dialog", { name: "Archived channels" }).waitFor({ timeout: 10000 });
        await quiet();
        await page.keyboard.press("Escape");
        await page.waitForTimeout(200);
      }
    });

    await part("reload", async () => {
      for (let i = 0; i < 2; i++) {
        await page.reload();
        await page.locator("[data-testid=sidebar]").first().waitFor({ timeout: 30000 });
        await settle(1500, 30000);
      }
    });

    await part("fixture-read", async () => {
      await go(`#/c/${room}`);
      await page.locator("[data-testid=timeline] li[data-message-id][data-kind]").first().waitFor({ timeout: 15000 });
      for (let i = 0; n("read") < reps * 3 && i < reps; i++) {
        const posts = page.locator("[data-testid=timeline] li[data-message-id][data-kind]");
        const post = posts.nth(Math.max(0, (await posts.count()) - 3));
        await answered("POST", /\/read$/, () => post.click({ modifiers: ["Alt"], position: { x: 300, y: 8 } }));
        await page.locator("[data-testid=new-line]").first().waitFor({ timeout: 5000 }).catch(() => {});
        await answered("POST", /\/read$/, () => page.keyboard.press("Escape"), 8000).catch(() => {});
        await quiet();
      }
    });

    await part("fixture-react", async () => {
      await go(`#/c/${room}`);
      const posts = page.locator("[data-testid=timeline] li[data-message-id][data-kind]");
      await posts.first().waitFor({ timeout: 15000 });
      for (let i = 0; i < reps; i++) {
        const post = posts.nth(Math.max(0, (await posts.count()) - 1 - (i % 3)));
        await post.scrollIntoViewIfNeeded();
        await post.hover();
        const quick = post.locator("[data-quick-reaction]").first();
        if (await quick.count()) {
          await answered("POST", /\/reactions$/, () => quick.click());
          await post.hover();
          await answered("POST", /\/reactions$/, () => post.locator("[data-quick-reaction]").first().click());
        } else {
          await answered("POST", /\/reactions$/, async () => {
            await post.locator("[data-add-reaction]").click();
            await page.getByRole("dialog", { name: "Add reaction" }).getByRole("button").filter({ hasText: "👍" }).first().click();
          });
        }
        await quiet();
      }
    });

    await part("fixture-send", async () => {
      await go(`#/c/${room}`);
      const input = page.locator("[data-testid=composer-input]").first();
      // A send wakes every agent in the room, so the room must hold only the owner.
      const members = await page.locator("[data-testid=channel-members]").getAttribute("aria-label");
      if (members !== "Members, 1 member") throw new Error(`the fixture room is not empty (${members}), so no send`);
      for (let i = 0; i < reps; i++) {
        await input.focus();
        await page.keyboard.type(`sweep send ${i + 1} ${new Date().toISOString()}`);
        await answered("POST", /\/send$/, () => page.keyboard.press("Enter"));
        await quiet();
      }
      // The fixture room grows by each pass's sends, so its older pages count too once it passes one page.
      if (n("older") < reps) await scrollOlder();
    });

    await part("fixture-upload", async () => {
      await go(`#/c/${room}`);
      const composer = page.locator("[data-testid=composer]").first();
      for (let i = 0; i < reps; i++) {
        const name = `sweep-${i + 1}.png`;
        await answered("POST", /^\/api\/uploads$/, async () => {
          const [chooser] = await Promise.all([page.waitForEvent("filechooser"), composer.getByRole("button", { name: "Attach files" }).click()]);
          await chooser.setFiles({ name, mimeType: "image/png", buffer: PNG });
        });
        await quiet();
        await composer.getByRole("button", { name: `Remove ${name}` }).click();
      }
    });

    let agentName = "";
    await part("fixture-dm-settings", async () => {
      await go(`#/c/${fixture.dm}`);
      agentName = (await page.locator("[data-testid=conversation-title]").first().innerText()).split("\n")[0].trim();
      await page.getByRole("button", { name: "Conversation actions" }).first().click();
      await page.getByRole("menuitem", { name: "Open agent" }).click();
      await page.locator(`[data-testid=agent-config][data-agent-id="${fixture.agent}"]`).waitFor({ timeout: 15000 });
      await quiet();
      const names = [`${agentName} r`, agentName];
      const times = reps % 2 ? reps + 1 : reps;
      for (let i = 0; i < times; i++) {
        const from = names[(i + 1) % 2];
        await page.getByRole("button", { name: `Actions for ${from}` }).first().click();
        await page.getByRole("menuitem", { name: "Rename" }).click();
        const field = page.locator("#rename-channel-name");
        await field.fill(names[i % 2]);
        await answered("PATCH", roomRe(fixture.dm), () => field.press("Enter"));
        await page.locator("#rename-channel-name").waitFor({ state: "detached", timeout: 10000 });
        await quiet();
      }
      await go(`#/c/${fixture.dm}`);
    });

    await part("fixture-members", async () => {
      await go(`#/c/${room}`);
      const name = agentName || fixture.agent.replace(/^ag_/, "").replace(/-/g, " ");
      const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const list = page.locator("[data-testid=channel-members-list]");
      const openList = async () => {
        if (!(await list.isVisible().catch(() => false))) await page.locator("[data-testid=channel-members]").click();
        await list.waitFor({ timeout: 10000 });
      };
      const remove = async () => {
        await openList();
        await list.locator(`[data-member="${fixture.agent}"]`).waitFor({ timeout: 15000 });
        await answered("DELETE", /\/members\//, () => list.getByRole("button", { name: new RegExp(`^Remove ${esc(name)} from`) }).click());
        await list.locator(`[data-member="${fixture.agent}"]`).waitFor({ state: "detached", timeout: 15000 });
        await page.keyboard.press("Escape");
      };
      // A run that stopped between an add and its remove left the agent in the room: take it out first.
      await openList();
      if (await list.locator(`[data-member="${fixture.agent}"]`).count()) await remove();
      else await page.keyboard.press("Escape");
      for (let i = 0; i < reps; i++) {
        await openList();
        await list.locator("[data-testid=members-add]").click();
        const picker = page.getByRole("dialog", { name: /^Add people to/ });
        await picker.locator("input").first().fill(name);
        await picker.getByRole("option", { name: new RegExp(esc(name)) }).first().click();
        try {
          await answered("POST", /\/members$/, () => picker.locator("[data-testid=member-picker-add]").click());
          await quiet();
        } finally {
          await remove();
        }
        await quiet();
      }
    });
  } finally {
    page.off("request", onRequest);
    console.error(`10-rooms calls ${JSON.stringify(counts)}`);
  }
  if (failures.length) throw new Error(`10-rooms parts failed: ${failures.join("; ")}`);
}
