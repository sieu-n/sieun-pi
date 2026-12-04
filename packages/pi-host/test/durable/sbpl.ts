/**
 * What a macOS sandbox profile (fence.ts `sandboxProfile`) decides for one file or socket operation on one path, read from its text on any
 * box: the last rule whose operation and path filter match wins, and `(allow default)` answers the rest. Only `subpath`, `literal` and
 * `regex` path filters are read, and a rule of the operation with no filter matches every path. A rule with any other filter, such as
 * `remote ip`, is left out, so a connect it would allow reads as denied here.
 */
interface Rule { allow: boolean; ops: string[]; paths: { kind: "subpath" | "literal" | "regex"; path: string }[]; any: boolean }

function rulesOf(profile: string): Rule[] {
  const rules: Rule[] = [];
  for (const form of profile.matchAll(/\((allow|deny) ([a-z*\- ]+?)((?: ?\([^()]*(?:\([^()]*\))?[^()]*\))*)\)/g)) {
    const filters = [
      ...[...form[3]!.matchAll(/\((subpath|literal) ("(?:[^"\\]|\\.)*")\)/g)].map(m => ({ kind: m[1] as "subpath" | "literal", path: JSON.parse(m[2]!) as string })),
      ...[...form[3]!.matchAll(/\(regex #"([^"]*)"\)/g)].map(m => ({ kind: "regex" as const, path: m[1]! })),
    ];
    const other = form[3]!.trim() && !filters.length;
    if (other) continue;
    rules.push({ allow: form[1] === "allow", ops: form[2]!.trim().split(/\s+/), paths: filters, any: !form[3]!.trim() });
  }
  return rules;
}

const covers = (rule: string, op: string): boolean =>
  rule === op || rule === "default" || rule.endsWith("*") && op.startsWith(rule.slice(0, -1));

/** Whether `profile` lets `op`, such as file-read-data, file-read-metadata, file-write-create or network-outbound, act on `path`. */
export function allows(profile: string, op: string, path: string): boolean {
  let allowed = false;
  for (const rule of rulesOf(profile)) {
    if (!rule.ops.some(name => covers(name, op))) continue;
    const matches = (f: Rule["paths"][number]) =>
      f.kind === "subpath" ? path === f.path || path.startsWith(`${f.path}/`) : f.kind === "regex" ? new RegExp(f.path).test(path) : path === f.path;
    if (rule.any || rule.paths.some(matches)) allowed = rule.allow;
  }
  return allowed;
}
