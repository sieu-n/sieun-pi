"""Every file the runtime's manifest sources import from outside themselves is a path prime-sync counts (components/prime-sync/sync.py
runtime_paths), so a change to it installs a new runtime. Run: python3 -B -m unittest tests/test_runtime_carries.py"""
import json
from pathlib import Path
import re
import subprocess
import unittest

REPO = Path(__file__).resolve().parents[1]
CODE = (".ts", ".mts", ".mjs", ".js", ".cjs", ".tsx", ".svelte")
SPECIFIER = re.compile(r"""(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["'](\.{1,2}/[^"']+)["']""")


def under(path: str, roots: set[str]) -> bool:
    return any(path == root or path.startswith(root + "/") for root in roots)


class RuntimeCarriesTests(unittest.TestCase):
    def test_every_file_the_manifest_sources_import_is_counted(self):
        tracked = set(subprocess.run(["git", "ls-files"], cwd=REPO, capture_output=True, text=True, check=True).stdout.splitlines())
        manifest = json.loads((REPO / "install-manifest.json").read_text())
        sources = {entry["source"] for entry in manifest["entries"] if entry.get("source")}
        counted = sources | set(manifest["carries"])

        def resolve(importer: str, specifier: str) -> str | None:
            base = (REPO / importer).parent / specifier
            for candidate in [base, *(base.with_name(base.name + ext) for ext in CODE), *(base / f"index{ext}" for ext in CODE)]:
                try:
                    name = str(candidate.resolve().relative_to(REPO))
                except ValueError:
                    continue
                if name in tracked:
                    return name
            return None

        seen: dict[str, str] = {}
        stack = [(name, name) for name in tracked if under(name, sources)]
        while stack:
            name, importer = stack.pop()
            if name in seen:
                continue
            seen[name] = importer
            if name.endswith(CODE) and (REPO / name).is_file():
                stack += [(found, name) for found in (resolve(name, m.group(1)) for m in SPECIFIER.finditer((REPO / name).read_text(errors="replace"))) if found]
        missing = sorted(f"{name} (imported by {seen[name]})" for name in seen if not under(name, counted))
        self.assertEqual(missing, [], "add these to install-manifest.json carries, or prime-sync will not install the runtime when they change")

    def test_carries_keep_the_paths_prime_sync_counted_before(self):
        carries = set(json.loads((REPO / "install-manifest.json").read_text())["carries"])
        self.assertLessEqual({"config", "skills", "package.json", "package-lock.json"}, carries)


if __name__ == "__main__":
    unittest.main()
