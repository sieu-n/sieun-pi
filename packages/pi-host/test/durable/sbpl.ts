/**
 * What a macOS sandbox profile (fence.ts `sandboxProfile`) decides for one file or socket operation on one path, read from its text on any
 * box: the last rule whose operation and path filter match wins, and `(allow default)` answers the rest. Only `subpath` and `literal` path
 * filters are read, and a rule of the operation with no filter matches every path. A rule with any other filter, such as `remote ip`, is
 * left out, so a connect it would allow reads as denied here.
 */
interface Rule { allow: boolean; ops: string[]; paths: { subpath: boolean; path: string }[]; any: boolean }

function rulesOf(profile: string): Rule[] {
  const rules: Rule[] = [];
  for (const form of profile.matchAll(/\((allow|deny) ([a-z*\- ]+?)((?: ?\([^()]*(?:\([^()]*\))?[^()]*\))*)\)/g)) {
    const filters = [...form[3]!.matchAll(/\((subpath|literal) ("(?:[^"\\]|\\.)*")\)/g)].map(m => ({ subpath: m[1] === "subpath", path: JSON.parse(m[2]!) as string }));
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
    if (rule.any || rule.paths.some(f => f.subpath ? path === f.path || path.startsWith(`${f.path}/`) : path === f.path)) allowed = rule.allow;
  }
  return allowed;
}
