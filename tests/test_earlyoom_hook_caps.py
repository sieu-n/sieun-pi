"""earlyoom's -N hook must hold CAP_KILL, or every SIGKILL it sends to an agent command session fails with EPERM.

earlyoom 1.9 clears its ambient capabilities at start, so a hook it execs keeps CAP_KILL only when earlyoom runs as
root. On 12-01 at 12:03:05Z on us-metal02 the hook ran as the packaged unit's DynamicUser and raised PermissionError twice.
"""
import configparser
import re
import unittest
from pathlib import Path

MEM = Path(__file__).resolve().parents[1] / "deploy/linux/memory"
DROPIN = "/etc/systemd/system/earlyoom.service.d/"


def installed_dropins() -> dict[str, str]:
    """Each earlyoom drop-in setup-memory.sh installs, by its source file name."""
    setup = (MEM / "setup-memory.sh").read_text()
    return {src: dst for src, dst in re.findall(r'^install -m \d+ "\$here/(\S+)" (\S+)$', setup, re.M) if dst.startswith(DROPIN)}


def service_settings() -> dict[str, str]:
    """The [Service] keys of those drop-ins, merged in the order systemd reads them, by destination name."""
    merged: dict[str, str] = {}
    for src, dst in sorted(installed_dropins().items(), key=lambda item: item[1]):
        parser = configparser.ConfigParser(interpolation=None, strict=False)
        parser.optionxform = str
        parser.read_string((MEM / src).read_text())
        merged.update(parser["Service"] if parser.has_section("Service") else {})
    return merged


class EarlyoomHookCapKill(unittest.TestCase):
    def test_earlyoom_runs_as_root_so_its_hook_keeps_cap_kill(self):
        settings = service_settings()
        self.assertEqual(settings.get("DynamicUser"), "no", f"no drop-in in {DROPIN} sets DynamicUser=no: {settings}")
        self.assertIn(settings.get("User", "root"), ("root", "0", ""))


if __name__ == "__main__":
    unittest.main()
