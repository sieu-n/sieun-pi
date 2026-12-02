import { DUTY_CHAT_ENV } from "../../src/shared/chat-duties.ts";

/**
 * The id of the chat that owns the running duty, from the env var the duty runner sets on every precheck (src/chat-duty-run.ts). A precheck
 * reads its own chat this way and never types the id (rule c281, test/duty-chat-literal.test.ts). A hand run sets it too:
 * `DUTY_CHAT=<chat id> node --import tsx scripts/duties/<file>.ts`.
 */
export function dutyChat(env: NodeJS.ProcessEnv = process.env): string {
  const id = env[DUTY_CHAT_ENV];
  if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error(`${DUTY_CHAT_ENV} is ${id ? `not a chat id: ${id}` : "not set"}; the duty runner sets it to the chat that owns the duty, and a hand run sets it to that chat's id`);
  return id;
}
