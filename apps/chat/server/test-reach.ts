/**
 * Whom a walk's test agent (`POST /api/agents {test: true}`) reaches from its own threads, beside the rooms the owner or the walk put it in:
 * a thread of a test agent with agent_message.send (app.ts `agentMessageAsAgent`, and pi-host's `sendRoot` for a thread of its own box), and
 * a test agent in a test room with set_room_member (app.ts `memberAsAgent`). Each refusal is the tool's error, so the walk's transcript shows
 * the try. A real agent's calls and the owner's routes take no such check.
 *
 * In the 14 days to 11-30, 5 of the 1,427 agent messages test agents' threads sent on us-metal02 went to a real agent's thread: each a
 * test DM comm thread that handed its owner ask to "agent factory · DM", which answered it (~/work/p477-common-designer/reach/count-14d.txt).
 * No set_room_member call by a test agent is on record; the route had the same gap, where a test agent that adds itself to a real channel
 * posts there and wakes its members.
 */
export const sendRefusal = (target: string): string =>
  `Not sent: you are a walk's test agent, and a test agent's agent_message reaches only its own threads and other test agents' threads. ${target} is not a test agent's thread.`;

export const memberRefusal = (why: string): string =>
  `Nothing changed: you are a walk's test agent, and a test agent's set_room_member changes only test agents in test rooms. ${why}`;
