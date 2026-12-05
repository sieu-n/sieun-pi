"""The texts an ipython cell runs, for the cpu-burner rule (cpu-burner.ts), so a loop quoted in a message, a wiki page or a print passes.

guard.ts sends a cell here only when its text holds a busy loop. stdin is the cell, and the last stdout line is {"texts": [...]}, or
{"texts": null} when the cell does not parse. A text is one of these, and cpu-burner.ts looks for the loop in each:
the command passed to bash(), a subprocess call or os.system, as a string, an f-string or an argv list; a string written to a file whose
path names a script, such as x.sh or x.py, which a later command may run; a string passed to exec(); and a while loop on a true constant
with an empty body in the cell's own code. A Name stands for the string the cell last assigned to it. On 12-05 agent factory's cell that only passed a report quoting a loop
to agent_message.send was refused, because the judge read the whole cell.
"""
import ast
import json
import re
import sys

COMMANDS = {"bash", "run", "Popen", "call", "check_call", "check_output", "getoutput", "getstatusoutput", "system", "popen",
            "create_subprocess_shell", "create_subprocess_exec"}
COMMAND_KWARGS = {"args", "command", "cmd"}
WRITES = {"write", "write_text", "writelines"}
SCRIPT = re.compile(r"\.(?:sh|bash|zsh|py|js|mjs|cjs|ts)\b")
MAGIC = re.compile(r"^\s*[!%]")


def trivial(stmt):
    return isinstance(stmt, (ast.Pass, ast.Continue)) or (isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant))


def texts(code):
    if code.lstrip().startswith("%%"):
        return []
    code = "\n".join("" if MAGIC.match(line) else line for line in code.split("\n"))
    tree = ast.parse(code)
    names, opened, out = {}, {}, []

    def segment(node):
        return ast.get_source_segment(code, node) or ""

    def text(node):
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            return node.value
        if isinstance(node, ast.JoinedStr):
            return "".join(v.value if isinstance(v, ast.Constant) else "{" + segment(v.value) + "}" for v in node.values)
        if isinstance(node, ast.Name):
            return names.get(node.id)
        if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Add, ast.Mod)):
            left, right = text(node.left), text(node.right)
            return None if left is None else left + (right or "")
        if isinstance(node, (ast.List, ast.Tuple)):
            parts = [text(e) for e in node.elts]
            return " ".join(p for p in parts if p is not None) or None
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in {"format", "strip", "lstrip", "rstrip"}:
            return text(node.func.value)
        if isinstance(node, ast.Call) and node.args and getattr(node.func, "attr", getattr(node.func, "id", "")) == "dedent":
            return text(node.args[0])
        return None

    def target(node):
        """The path text of a file a write goes to: open(P), Path(P), a with-bound file, or the receiver's own source."""
        if isinstance(node, ast.Name) and node.id in opened:
            return opened[node.id]
        if isinstance(node, ast.Call) and node.args:
            return f"{segment(node)} {text(node.args[0]) or ''}"
        if isinstance(node, ast.Name):
            return f"{node.id} {names.get(node.id) or ''}"
        return segment(node)

    def visit(node):
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            value = text(node.value)
            if value is not None:
                names[node.targets[0].id] = value
            elif isinstance(node.value, ast.Call):
                names[node.targets[0].id] = target(node.value)
        if isinstance(node, (ast.With, ast.AsyncWith)):
            for item in node.items:
                if isinstance(item.optional_vars, ast.Name):
                    opened[item.optional_vars.id] = target(item.context_expr)
        if isinstance(node, ast.While) and isinstance(node.test, ast.Constant) and node.test.value and all(trivial(s) for s in node.body):
            out.append("while True:\tpass")
        if isinstance(node, ast.Call):
            name = node.func.attr if isinstance(node.func, ast.Attribute) else getattr(node.func, "id", "")
            first = node.args[0] if node.args else None
            if name in COMMANDS:
                arg = first or next((kw.value for kw in node.keywords if kw.arg in COMMAND_KWARGS), None)
                if name == "create_subprocess_exec":
                    arg = ast.List(elts=list(node.args))
                found = text(arg) if arg is not None else None
                if found:
                    out.append(found)
            elif name in WRITES and isinstance(node.func, ast.Attribute) and first is not None:
                if SCRIPT.search(target(node.func.value) or ""):
                    found = text(first)
                    if found:
                        out.append(found)
            elif name == "exec" and first is not None:
                found = text(first)
                if found:
                    out.append(found)
        for child in ast.iter_child_nodes(node):
            visit(child)

    visit(tree)
    return out


def main():
    code = sys.stdin.read()
    try:
        found = texts(code)
    except SyntaxError:
        found = None
    print(json.dumps({"texts": found}))


if __name__ == "__main__":
    main()
