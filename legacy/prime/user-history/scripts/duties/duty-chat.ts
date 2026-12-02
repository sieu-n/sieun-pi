import { DUTY_CHAT_ENV } from "../../src/shared/chat-duties.ts";

const CHAT_ID = /^[a-zA-Z0-9_-]{1,128}$/;

/**
 * The id of the chat that owns the running duty. A caller that runs a precheck itself names the chat as the first argument, such as
 * auto-sns-agent's scripts/duties/ci/ci-monitoring.mjs, which reads its chat from ops/alert-relay/owners.json. Without one, the id comes from
 * the env var the duty runner sets on every precheck (src/chat-duty-run.ts). A precheck never types the id itself (rule c281,
 * test/duty-chat-literal.test.ts). A hand run passes either: `node --import tsx scripts/duties/<file>.ts <chat id>` or
 * `DUTY_CHAT=<chat id> node --import tsx scripts/duties/<file>.ts`.
 */
export function dutyChat(env: NodeJS.ProcessEnv = process.env, arg?: string): string {
  if (arg !== undefined) {
    if (!CHAT_ID.test(arg)) throw new Error(`the chat argument is not a chat id: ${arg}`);
    return arg;
  }
  const id = env[DUTY_CHAT_ENV];
  if (!id || !CHAT_ID.test(id)) throw new Error(`${DUTY_CHAT_ENV} is ${id ? `not a chat id: ${id}` : "not set"}; the duty runner sets it to the chat that owns the duty, and a caller that runs the precheck itself passes the chat id as its first argument`);
  return id;
}
