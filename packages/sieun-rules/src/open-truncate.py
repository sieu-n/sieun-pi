"""Refuses a Python statement that opens a file for write and reads the same file in one statement (12-05, 10-10).

`open(f, 'w').write(g(open(f).read()))` truncates f when the write open runs, before the inner read, so it writes g('') and leaves f
empty. On 10-10 a job emptied auto-sns-agent's root package.json that way, and on 12-05 at 03:55Z another emptied the shared checkout's
package.json and turbo.json, and every node script on us-metal02 failed with ERR_INVALID_PACKAGE_CONFIG. guard.ts runs this judge on an
ipython cell before the cell runs: stdin is the cell, the last stdout line is {"refuse": <reason or null>}.

A write open is `open(X, mode)`, `io.open`, `codecs.open` or `X.open(mode)` whose literal mode holds "w". A read of the same file is
`open(X)` with a mode without "w", "a" or "x", or `X.open()`, `X.read_text()` or `X.read_bytes()`, where X dumps to the same AST.
One simple statement holding both is refused, and so is a `with` that opens X for write and reads X in its items or body.
`p.write_text(p.read_text())` reads before it opens and the two-statement form reads into a variable first, so both pass.
"""
import ast
import json
import re
import sys

OPEN_FUNCS = {"open", "io.open", "codecs.open", "builtins.open"}
READ_METHODS = {"read_text", "read_bytes"}


def dotted(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        base = dotted(node.value)
        return f"{base}.{node.attr}" if base else None
    return None


def literal_mode(call, position):
    for kw in call.keywords:
        if kw.arg == "mode":
            return kw.value.value if isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, str) else None
    if len(call.args) > position:
        arg = call.args[position]
        return arg.value if isinstance(arg, ast.Constant) and isinstance(arg.value, str) else None
    return "r"


def classify(call):
    """Returns ("write" | "read", key of the file expression) or None."""
    if not isinstance(call, ast.Call):
        return None
    name = dotted(call.func)
    if name in OPEN_FUNCS:
        target = call.args[0] if call.args else next((kw.value for kw in call.keywords if kw.arg == "file"), None)
        mode = literal_mode(call, 1)
    elif isinstance(call.func, ast.Attribute) and call.func.attr == "open":
        target = call.func.value
        mode = literal_mode(call, 0)
    elif isinstance(call.func, ast.Attribute) and call.func.attr in READ_METHODS and not call.args:
        return ("read", ast.dump(call.func.value))
    else:
        return None
    if target is None or mode is None:
        return None
    if "w" in mode:
        return ("write", ast.dump(target))
    if not set(mode) & set("ax+"):
        return ("read", ast.dump(target))
    return None


def opens(nodes):
    found = []
    for node in nodes:
        for sub in ast.walk(node):
            kind = classify(sub)
            if kind:
                found.append((kind[0], kind[1], sub))
    return found


def clash(writing, reading):
    writes = {key for kind, key, _ in opens(writing) if kind == "write"}
    return any(kind == "read" and key in writes for kind, key, _ in opens(reading))


def statements(tree):
    """Yields (nodes whose write opens count, nodes whose reads count, the statement to quote): every simple statement, and every
    with statement's items, whose write opens truncate before anything in the items or the body reads."""
    for node in ast.walk(tree):
        if isinstance(node, (ast.With, ast.AsyncWith)):
            yield node.items, [*node.items, *node.body], node
        elif isinstance(node, ast.stmt) and not hasattr(node, "body") and not hasattr(node, "cases"):
            yield [node], [node], node


MAGIC = re.compile(r"^(\s*)(?:[!%].*)$")


def parse(code):
    lines = [MAGIC.sub(lambda m: f"{m.group(1)}pass", line) for line in code.split("\n")]
    flags = ast.PyCF_ONLY_AST | getattr(ast, "PyCF_ALLOW_TOP_LEVEL_AWAIT", 0)
    return compile("\n".join(lines), "<cell>", "exec", flags=flags, dont_inherit=True)


def judge(code):
    try:
        tree = parse(code)
    except (SyntaxError, ValueError):
        return None
    for writing, reading, stmt in statements(tree):
        if not clash(writing, reading):
            continue
        line = (ast.get_source_segment(code, stmt) or "").split("\n")[0][:160]
        return (
            f"global-rules: line {stmt.lineno} opens a file for write and reads the same file in one statement: {line}\n"
            "open(X, 'w') truncates X before the read in the same statement runs, so it writes back an empty or partial file. "
            "On 12-05 at 03:55Z this emptied the shared checkout's package.json and turbo.json, and every node script on us-metal02 failed "
            "with ERR_INVALID_PACKAGE_CONFIG. Read into a variable first, as `text = open(X).read()` and then `open(X, 'w').write(g(text))` "
            "on the next line, or use `p.write_text(g(p.read_text()))`, or the edit skill: `await edit(path=X, old_str=..., new_str=...)`."
        )
    return None


if __name__ == "__main__":
    print(json.dumps({"refuse": judge(sys.stdin.read())}))
