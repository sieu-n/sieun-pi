"""Owner rule c230 in the Python kernel: packages/sieun-rules/src/kernel-guard.py refuses a direct read of a platform host.

Each case runs a fresh Python process that loads the guard as kernel-guard.ts does and then adds a second audit hook that stops every
DNS lookup the guard let through, so no case reaches the network even on code without the guard. A refused read raises the guard's
c230 error; a read the guard passes raises the stopper's error instead. The proxy case reads through a fake proxy on 127.0.0.1.
Run with: .venv/bin/python -B -m unittest tests/test_kernel_platform_guard.py
"""

import json
import os
import subprocess
import sys
import tempfile
import textwrap
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
GUARD = REPO / "packages" / "sieun-rules" / "src" / "kernel-guard.py"
CASES = json.loads((REPO / "packages" / "sieun-rules" / "test" / "platform-host-cases.json").read_text())
PATTERN = json.loads((REPO / "packages" / "sieun-rules" / "test" / "platform-host-pattern.json").read_text())

PRELUDE = textwrap.dedent(
    """
    import json, sys
    guard = sys.argv[1]
    guard_ns = {"__name__": "global_rules_send_guard", "__file__": guard}
    exec(compile(open(guard).read(), guard, "exec"), guard_ns)

    class Stopped(Exception):
        pass

    def stopper(event, args):
        if event == "socket.getaddrinfo" and args[0] not in ("127.0.0.1", "localhost"):
            raise Stopped(f"stopped before the network: {args[0]}")

    sys.addaudithook(stopper)

    def outcome(read):
        try:
            read()
            return "went"
        except BaseException as error:
            seen = error
            while seen is not None:
                if "c230" in str(seen):
                    return "refused"
                if type(seen).__name__ == "Stopped":
                    return "passed"
                seen = seen.__cause__ or seen.__context__
            return f"{type(error).__name__}: {error}"
    """
)


def run(body: str, *args: str) -> dict:
    proc = subprocess.run(
        [sys.executable, "-B", "-c", PRELUDE + textwrap.dedent(body), str(GUARD), *args],
        capture_output=True, text=True, timeout=60,
        # Without the live guard a kernel's python-child puts on PYTHONPATH, which would load first and keep this one from installing.
        env={k: v for k, v in os.environ.items() if k != "PYTHONPATH"},
    )
    lines = proc.stdout.strip().splitlines()
    if proc.returncode or not lines:
        raise AssertionError(proc.stderr or proc.stdout)
    return json.loads(lines[-1])


class KernelPlatformGuard(unittest.TestCase):
    def test_an_instagram_profile_page_is_refused_in_httpx_requests_urllib_and_async_httpx(self):
        out = run(
            """
            import asyncio, httpx, requests, urllib.request
            url = "https://www.instagram.com/someprofile/"
            async def async_get():
                async with httpx.AsyncClient() as client:
                    await client.get(url)
            print(json.dumps({
                "httpx": outcome(lambda: httpx.get(url)),
                "requests": outcome(lambda: requests.get(url, timeout=5)),
                "urllib": outcome(lambda: urllib.request.urlopen(url, timeout=5)),
                "async_httpx": outcome(lambda: asyncio.run(async_get())),
            }))
            """
        )
        self.assertEqual(out, {"httpx": "refused", "requests": "refused", "urllib": "refused", "async_httpx": "refused"})

    def test_the_refusal_names_c230_and_the_crawler_api(self):
        out = run(
            """
            import httpx
            try:
                httpx.get("https://www.youtube.com/feeds/videos.xml?channel_id=UC")
                print(json.dumps("went"))
            except BaseException as error:
                print(json.dumps(str(error)))
            """
        )
        self.assertIn("www.youtube.com", out)
        self.assertIn("c230", out)
        self.assertIn("https://crawler.virev.ai/api/live/<platform>/<operation>", out)
        self.assertIn("/api/crawl/fetch", out)

    def test_cdn_media_and_company_sites_pass_the_guard(self):
        out = run(
            """
            import httpx
            urls = ["https://scontent-icn2-1.cdninstagram.com/v/t51.2885-15/a.jpg", "https://p16-sign-va.tiktokcdn.com/a.jpeg",
                    "https://i.ytimg.com/vi/a/hqdefault.jpg", "https://www.stripe.com/", "https://virev.ai/"]
            print(json.dumps({u: outcome(lambda: httpx.get(u)) for u in urls}))
            """
        )
        self.assertEqual(set(out.values()), {"passed"}, out)

    def test_every_shared_case_agrees_with_the_guard_through_socket_getaddrinfo(self):
        out = run(
            """
            import socket
            hosts = json.loads(sys.argv[2])
            print(json.dumps({h: outcome(lambda: socket.getaddrinfo(h, 443)) for h in hosts}))
            """,
            json.dumps(CASES["refused"] + CASES["passes"]),
        )
        self.assertEqual({h for h, v in out.items() if v == "refused"}, set(CASES["refused"]))
        self.assertEqual({h for h, v in out.items() if v == "passed"}, set(CASES["passes"]))

    def test_a_pattern_entry_refuses_every_host_it_fully_matches_through_socket_getaddrinfo(self):
        out = run(
            """
            import socket
            fixture = json.loads(sys.argv[2])
            hosts = guard_ns["PLATFORM_LIST"]
            guard_ns["PLATFORM_LIST"] = {**hosts, "platform": [*hosts["platform"], fixture["entry"]]}
            print(json.dumps({h: outcome(lambda: socket.getaddrinfo(h, 443)) for h in fixture["refused"] + fixture["passes"]}))
            """,
            json.dumps(PATTERN),
        )
        self.assertEqual({h for h, v in out.items() if v == "refused"}, set(PATTERN["refused"]))
        self.assertEqual({h for h, v in out.items() if v == "passed"}, set(PATTERN["passes"]))

    def test_a_read_through_a_proxy_resolves_only_the_proxy_and_passes(self):
        seen = []

        class Proxy(BaseHTTPRequestHandler):
            def do_GET(self):
                seen.append(self.path)
                self.send_response(200)
                self.send_header("content-length", "2")
                self.end_headers()
                self.wfile.write(b"ok")

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Proxy)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            out = run(
                """
                import httpx
                with httpx.Client(proxy=f"http://127.0.0.1:{sys.argv[2]}") as client:
                    print(json.dumps(client.get("http://www.instagram.com/someprofile/").text))
                """,
                str(server.server_address[1]),
            )
        finally:
            server.shutdown()
            server.server_close()
        self.assertEqual(out, "ok")
        self.assertEqual(seen, ["http://www.instagram.com/someprofile/"])

    def test_a_yt_dlp_command_the_kernel_starts_is_refused_before_it_runs(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake = Path(tmp) / "yt-dlp"
            fake.write_text(f"#!/bin/sh\necho ran >> {tmp}/ran.log\n")
            fake.chmod(0o755)
            out = run(
                """
                import os, subprocess
                os.environ["PATH"] = sys.argv[2] + os.pathsep + os.environ["PATH"]
                print(json.dumps({
                    "argv": outcome(lambda: subprocess.run(["yt-dlp", "https://www.youtube.com/watch?v=aB-yneA_n7M"], check=True)),
                    "shell": outcome(lambda: subprocess.run("yt-dlp -j https://www.youtube.com/@HettoVT/shorts", shell=True, check=True)),
                    "cdn": outcome(lambda: subprocess.run(["yt-dlp", "https://i.ytimg.com/vi/x/hqdefault.jpg"], check=True)),
                }))
                """,
                tmp,
            )
            ran = (Path(tmp) / "ran.log").read_text() if (Path(tmp) / "ran.log").exists() else ""
        self.assertEqual(out, {"argv": "refused", "shell": "refused", "cdn": "went"})
        self.assertEqual(ran, "ran\n")


if __name__ == "__main__":
    unittest.main()
