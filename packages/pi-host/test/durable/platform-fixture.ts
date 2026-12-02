/** The platform agent the role text tests name, as apps/chat's agent list gives it once the owner set the role (agent-profile.ts `PlatformAgent`). */
import type { PlatformAgent } from "../../src/durable/agent-profile.ts";

export const PLATFORM: PlatformAgent = { id: "ag_agent-factory", name: "agent factory" };
