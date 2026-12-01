import { homedir } from "node:os";
import { join } from "node:path";
import type { Host } from "./hosts.ts";

/**
 * Copies of other boxes' session files, refreshed by byte range, so readers that open a session file by path work for every host. HOME is read
 * at each call: on 10-25 at 07:45Z a one-process run of the whole test suite loaded this module before mac-offline-first-frame.test.ts pointed
 * HOME at a temp folder, and that test wrote its 2 fixture rows over the real Mac copy, so d9 could no longer place 5 held steps on the Mac.
 */
export const mirrorDir = (): string => join(homedir(), ".cache/sieun-pi/hosts");

/** Where this box keeps its copy of another box's file. */
export const mirrorPath = (host: Pick<Host, "name">, path: string): string => join(mirrorDir(), host.name, path);

/** Where this box keeps its copy of a box's session list (`SessionPeer`) across restarts. */
export const copyPath = (name: string): string => join(mirrorDir(), `${name}.sessions.json`);
