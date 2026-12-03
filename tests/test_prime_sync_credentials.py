"""prime-sync reaches GitHub only with its per-repo deploy keys, and never with the owner's gh login. Until 12-03 install.py copied
`gh auth token` into ~/.config/prime-sync/github-token and every git call of a run used it, and on 12-03 a sandboxed test agent read
that file and used the token on auto-sns-agent. A deploy key works on one repo, read-only on sieun-pi and read-write on
prime-shared-state.

SYNC_PY=<old sync.py> INSTALL_PY=<old install.py> runs the cases against old files, where they fail."""
import importlib.util, os, re, subprocess, tempfile, unittest
from pathlib import Path

HERE = Path(__file__).resolve().parents[1] / 'components' / 'prime-sync'
SYNC = Path(os.environ.get('SYNC_PY') or HERE / 'sync.py')
INSTALL = Path(os.environ.get('INSTALL_PY') or HERE / 'install.py')
# Each pattern is a way to read or copy the gh token: its CLI, its env vars, its config folder, its git helper, or the old copy.
TOKEN_READS = [r'"gh"', r"'gh'", r'gh auth', r'GH_TOKEN', r'GITHUB_TOKEN', r'\.config/gh', r'"\.config", "gh"', r'hosts\.yml',
               r'git-credential', r'x-access-token', r'github-token']


def load(path):
    spec = importlib.util.spec_from_file_location(f'prime_sync_{path.stem}', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class NoGhToken(unittest.TestCase):
    def test_no_code_reads_the_gh_token_or_the_old_copy(self):
        hits = []
        for path in (SYNC, INSTALL):
            for number, line in enumerate(path.read_text().splitlines(), 1):
                if 'github-token' in line and '.unlink(' in line:
                    continue
                hits += [f'{path}:{number}: {line.strip()}' for pattern in TOKEN_READS if re.search(pattern, line)]
        self.assertEqual(hits, [], 'prime-sync must reach GitHub only through its deploy keys')

    def test_git_runs_no_credential_helper_from_the_box_git_config(self):
        with tempfile.TemporaryDirectory() as home:
            marker = Path(home) / 'helper-ran'
            Path(home, '.gitconfig').write_text(f'[credential "https://github.com"]\n\thelper = !touch {marker} && echo password=leak\n'
                                                f'[credential]\n\thelper = !touch {marker} && echo password=leak\n')
            saved = dict(os.environ)
            os.environ.update({'HOME': home, 'XDG_CONFIG_HOME': home})
            try:
                env = load(SYNC).git_env()
            finally:
                os.environ.clear()
                os.environ.update(saved)
            done = subprocess.run(['git', 'credential', 'fill'], input='protocol=https\nhost=github.com\n\n', capture_output=True,
                                  text=True, env=env, timeout=30)
            self.assertFalse(marker.exists(), 'a run must not call the box credential helper, which gh setup-git points at the gh login')
            self.assertNotIn('password=leak', done.stdout)

    def test_each_github_repo_gets_only_its_own_deploy_key(self):
        sync = load(SYNC)
        ssh = sync.remote_env('git@github.com:sieu-n/sieun-pi.git')['GIT_SSH_COMMAND']
        self.assertIn(str(sync.KEY_DIR / 'deploy-sieun-pi'), ssh)
        for option in ('-F /dev/null', 'IdentitiesOnly=yes', 'IdentityAgent=none', 'StrictHostKeyChecking=yes'):
            self.assertIn(option, ssh)
        self.assertIn('deploy-prime-shared-state', sync.remote_env('git@github.com:sieu-n/prime-shared-state.git')['GIT_SSH_COMMAND'])
        self.assertNotIn('GIT_SSH_COMMAND', sync.remote_env('/tmp/local-remote'))


if __name__ == '__main__':
    unittest.main()
