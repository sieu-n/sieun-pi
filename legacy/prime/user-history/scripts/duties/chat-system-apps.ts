import { type DutyRow, worst } from "../../../../../apps/chat/web/src/lib/api/shared/duty.ts";
import { BASE } from "./apps-chat.ts";
import type { ChatBoard } from "../../src/shared/types.ts";
import { linkedBoards, type NamedChat } from "../../src/shared/todo-hold.ts";
import type { FleetDuty } from "./duty-fleet.ts";

/**
 * The chats of the new chat app (apps/chat on :5184), which the Chat system duty (d9, chat-system.ts) counts beside the Prime chats. Since
 * 10-29 vent, seo, mcp and others run there, and their Prime copies sit paused. The d9 run at 07:14Z on 11-03 read only the Prime chats and
 * reported duties_green_pct 75 while :5184 showed vent d2, seo d1 and seo d2 red. sw factory runs those chats, so d9 counts them and sends them
 * no push (AI harness VP, 11-03).
 */

/** A :5184 chat with the duty rows `GET /api/agents/:id/duties` lists. */
export interface AppsDutyChat { id: string; name: string; duties: DutyRow[] }

type Get = (url: string) => Promise<unknown>;
const getJson: Get = async url => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.json() as Promise<unknown>;
};

/** Every chat the :5184 app lists (not archived, no test agent) with its duties; `error` names the read that failed. */
export async function readAppsChats(base = BASE, get: Get = getJson): Promise<{ chats: AppsDutyChat[]; error?: string }> {
  try {
    const agents = await get(`${base}/api/agents`) as { id: string; name: string; kind?: string; archived?: boolean }[];
    const chats = await Promise.all(agents.filter(agent => agent.kind === "chat" && !agent.archived).map(async (agent): Promise<AppsDutyChat> => {
      const { duties } = await get(`${base}/api/agents/${encodeURIComponent(agent.id)}/duties`) as { duties?: DutyRow[] };
      return { id: agent.id, name: agent.name, duties: duties ?? [] };
    }));
    return { chats };
  } catch (error) {
    return { chats: [], error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The boards of the :5184 chats (`apps`) that the Prime boards' waits name (`linkedBoards`, names resolved by `chats`), each read once from
 * `GET /api/agents/:id/board`; null for one that cannot be read. d9 reads them so a fix step that waits on a :5184 chat's open For you todo,
 * such as Crawler guy's t8, is held by it.
 */
export async function linkedAppsBoards(boards: ReadonlyMap<string, ChatBoard | null>, apps: ReadonlySet<string>, chats: readonly NamedChat[],
  base = BASE, get: Get = getJson): Promise<Map<string, ChatBoard | null>> {
  const reads = new Map<string, Promise<ChatBoard | null>>();
  const read = (id: string): Promise<ChatBoard | null> => {
    if (!apps.has(id)) return Promise.resolve(null);
    const known = reads.get(id) ?? get(`${base}/api/agents/${encodeURIComponent(id)}/board`).then(body => (body as { board?: ChatBoard }).board ?? null, () => null);
    reads.set(id, known);
    return known;
  };
  for (const [id, board] of boards) if (board) await linkedBoards(board, id, read, chats);
  return new Map(await Promise.all([...reads].map(async ([id, board]) => [id, await board] as const)));
}

/**
 * A :5184 chat's active duties as d9 counts them: green or red by the worst light of the newest run, as the card's dot reads, with the red
 * runs in a row as its misses. An amber worst light reads "not measured" (lights.mjs makes a key with no number or n 0 amber), so an amber
 * duty, a failed helper's run and a duty with no run are pending and stay out of duties_green_pct, as a Prime duty with no measured run does.
 */
export function appsFleetDuties(chat: AppsDutyChat): FleetDuty[] {
  return chat.duties.filter(row => row.duty.status === "active").map(row => {
    const runs = [...row.runs].sort((a, b) => b.at - a.at);
    const newest = runs[0] ? worst(runs[0].lights) : null;
    const misses = runs.findIndex(run => worst(run.lights) !== "red");
    return { chat: chat.id, duty: row.duty.id, name: row.duty.name, green: newest === "green", misses: misses < 0 ? runs.length : misses, stuck: false,
      ...newest === "green" || newest === "red" ? {} : { pending: true as const } };
  });
}

const plainName = (name: string): string => name.replace(/[([][^)\]]*[)\]]/g, "").trim().toLowerCase();

/**
 * The Prime chats that moved to :5184, whose paused copies d9 stops counting so nothing counts twice: a Prime chat whose duties folder a :5184
 * chat's imported runs name (`importPrime` keeps each run's detail path, such as `browser-chat/duties/01a14dd5-.../d1-261028-0704.json`), or
 * whose name matches a :5184 chat's once tags like "(temp)" are dropped ("(temp) mcp" and "mcp").
 */
export function movedPrimeChats(apps: readonly AppsDutyChat[], prime: ReadonlyMap<string, string>): Set<string> {
  const named = new Set(apps.map(chat => plainName(chat.name)));
  const cited = new Set(apps.flatMap(chat => chat.duties.flatMap(row => row.runs.flatMap(run => {
    const match = /browser-chat\/duties\/([0-9a-f-]{36})\//.exec(run.detail ?? "");
    return match ? [match[1]!] : [];
  }))));
  return new Set([...prime].filter(([id, name]) => cited.has(id) || named.has(plainName(name))).map(([id]) => id));
}

/** The share of green duties over the judged ones, floored to a tenth as `dutyFleet` floors it, so one red duty reads under 100. */
export function greenPct(duties: readonly Pick<FleetDuty, "green" | "pending">[]): number {
  const judged = duties.filter(duty => !duty.pending);
  return judged.length ? Math.floor(1000 * judged.filter(duty => duty.green).length / judged.length) / 10 : 100;
}
