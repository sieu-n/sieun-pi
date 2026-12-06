/**
 * The first line of an agent message, which the receiver's model reads to know who sent it and how to answer. pi-host's sends
 * (`message.ts`, rlm.ts `sendAcross`) and apps/chat's route for a script's POST (app.ts `agentMessageAsAgent`) build it here, so the two
 * cannot drift. It imports nothing, so apps/chat's server can import it without pi-rlm's packages.
 */

/** `[agent-message from <rel>:<name>]`, the header Prime's host builds. */
export function header(fromName: string, rel: "parent" | "sibling" | "child" | undefined): string {
  const name = fromName.replace(/[\]\n]/g, " ").trim() || "unknown";
  return `[agent-message from ${rel ? `${rel}:${name}` : name}]`;
}

/** The first line of a send to a Prime root or a thread on another box, so the receiver answers by the thread's full id (the shared wire format). */
export function piThreadHeader(name: string, id: string): string {
  return `${header(name, "sibling").slice(0, -1)} (${id}, a pi-host thread); answer with agent_message.send(text, receiver_role="sibling", receiver_name=${JSON.stringify(id)})]`;
}
