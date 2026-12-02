/** Types of scripts/tailnet-front.mjs for its test. */
export interface WhoIs { LoginName?: string; DisplayName?: string }
export type Headers = Record<string, string | string[] | undefined>;
export function callerHeaders(ip: string, who: WhoIs | null): Record<string, string>;
export function callHeaders(headers: Headers, caller: Record<string, string>): Headers;
export function answerHeaders(headers: Headers, http2: boolean): Headers;
export function upgradeHead(method: string, url: string, rawHeaders: string[], caller: Record<string, string>): string;
export const LISTEN_OPTIONS: { noDelay: boolean };
