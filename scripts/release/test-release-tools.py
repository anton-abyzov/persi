#!/usr/bin/env python3
"""release_tools.py in temporary folders: workspace packages, SHA256SUMS, the Google pair file,
the previous release, release notes, the public notes check, which failed server files are worth
a retry, stage-1 ordering, the retry lines of the timing table and one attempt's retries.
release.sh --self-test runs it.

Run: python3 -B scripts/release/test-release-tools.py
"""
import contextlib
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

os.environ.pop('GITHUB_REPOSITORY', None)  # The tests expect the default repository, not a CI run's own.
import release_tools  # noqa: E402
import release_context  # noqa: E402

GIT = ['git', '-c', 'user.name=Release Test', '-c', 'user.email=release-test@example.invalid',
       '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main']
GIT_ENV = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM='1')


def cli(*argv, stdin=''):
    out, err = io.StringIO(), io.StringIO()
    previous = sys.stdin
    sys.stdin = io.StringIO(stdin)
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = release_tools.main(list(argv))
    finally:
        sys.stdin = previous
    return code, out.getvalue(), err.getvalue()


class Temporary(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.temporary.name)

    def tearDown(self):
        self.temporary.cleanup()

    def package(self, directory, test=True, name=None):
        path = self.root / directory
        path.mkdir(parents=True, exist_ok=True)
        scripts = {'test': 'vp test run'} if test else {'build': 'vp build'}
        (path / 'package.json').write_text(json.dumps({'name': name or directory, 'scripts': scripts}))


class Packages(Temporary):
    def test_every_tested_package_but_the_root_and_the_server(self):
        (self.root / 'pnpm-workspace.yaml').write_text(
            'packages:\n  - "apps/*"\n  - packages/*\n  - scripts\n\ncatalog:\n  x: 1\n')
        self.package('.', name='monorepo')
        for directory in ('apps/server', 'apps/web', 'packages/shared', 'scripts'):
            self.package(directory)
        self.package('packages/untested', test=False)
        self.package('apps/web/node_modules/dep')
        self.assertEqual([entry[0] for entry in release_tools.packages(self.root)],
                         ['apps/web', 'packages/shared', 'scripts'])
        (self.root / 'apps/server/package.json').write_text('{"name": "server", "scripts": {}}')
        with self.assertRaises(release_tools.ToolError):
            release_tools.packages(self.root)


class PinnedObjects(Temporary):
    def test_object_ids_in_audit_sources_only_once_and_sorted(self):
        (self.root / 'node_modules').mkdir()
        (self.root / 'node_modules/x.mjs').write_text("'cccccccccccccccccccccccccccccccccccccccc'")
        (self.root / 'a.test.mjs').write_text("git show 0123456789abcdef0123456789abcdef01234567:pnpm-lock.yaml aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa 0123456789abcdef0123456789abcdef01234567")
        (self.root / 'reviewed.json').write_text('{"commit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "long": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0"}')
        (self.root / 'notes.md').write_text('dddddddddddddddddddddddddddddddddddddddd')
        self.assertEqual(release_tools.pinned_objects(self.root), ['0123456789abcdef0123456789abcdef01234567', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'])
        self.assertEqual(release_tools.pinned_objects(self.root / 'missing'), [])


class Sums(Temporary):
    def test_written_appended_verified_and_tampering_caught(self):
        for name in ('a.zip', 'b.tar.gz', 'plan.json'):
            (self.root / name).write_text('content of %s' % name)
        sums = self.root / 'SHA256SUMS'
        self.assertEqual(cli('sums', '--dir', str(self.root), '--out', str(sums), 'a.zip', 'b.tar.gz')[0], 0)
        self.assertEqual(cli('sums', '--dir', str(self.root), '--out', str(sums), '--append', 'plan.json')[0], 0)
        self.assertEqual([line.split()[1] for line in sums.read_text().splitlines()], ['a.zip', 'b.tar.gz', 'plan.json'])
        self.assertEqual(cli('verify-sums', '--dir', str(self.root), 'a.zip', 'plan.json')[0], 0)
        self.assertEqual(cli('sums', '--dir', str(self.root), '--out', str(sums), '--append', 'a.zip')[0], 1)
        (self.root / 'a.zip').write_text('changed')
        code, _out, err = cli('verify-sums', '--dir', str(self.root), 'a.zip')
        self.assertEqual(code, 1)
        self.assertIn('does not match', err)
        self.assertEqual(cli('verify-sums', '--dir', str(self.root), 'missing.zip')[0], 1)


class PreviousWithoutPlanInSums(Temporary):
    """The prev stage: 1.0.38 shipped a SHA256SUMS without studio-update.json."""

    def release(self, plan_listed, plan_digest='right', sums_digest='right'):
        (self.root / 'studio-update.json').write_text('{"version": "1.0.38"}\n')
        (self.root / 'deployment-helpers-manifest.json').write_text('{"files": []}\n')
        names = ['deployment-helpers-manifest.json'] + (['studio-update.json'] if plan_listed else [])
        self.assertEqual(cli('sums', '--dir', str(self.root), '--out', str(self.root / 'SHA256SUMS'), *names)[0], 0)
        assets = []
        for name in ('SHA256SUMS', 'studio-update.json', 'deployment-helpers-manifest.json'):
            kind = {'SHA256SUMS': sums_digest, 'studio-update.json': plan_digest}.get(name, 'right')
            digest = {'right': 'sha256:' + release_tools.sha256(self.root / name), 'wrong': 'sha256:' + '0' * 64,
                      'none': None}[kind]
            assets.append({'name': name, 'digest': digest})
        (self.root / 'assets.json').write_text(json.dumps(assets))

    def verify(self):
        return cli('verify-sums', '--dir', str(self.root), '--digests', str(self.root / 'assets.json'),
                   'studio-update.json', 'deployment-helpers-manifest.json')

    def test_listed_plan_passes_with_or_without_digests(self):
        self.release(plan_listed=True)
        self.assertEqual(self.verify()[:2], (0, ''))
        self.release(plan_listed=True, plan_digest='none', sums_digest='none')
        self.assertEqual(self.verify()[:2], (0, ''))

    def test_unlisted_plan_is_accepted_only_on_its_github_digest(self):
        self.release(plan_listed=False)
        code, out, _err = self.verify()
        self.assertEqual(code, 0)
        self.assertIn('studio-update.json is not listed in SHA256SUMS; it matches the sha256 digest', out)

    def test_unlisted_plan_without_a_digest_is_refused(self):
        self.release(plan_listed=False, plan_digest='none')
        code, _out, err = self.verify()
        self.assertEqual(code, 1)
        self.assertIn('studio-update.json is not listed in SHA256SUMS and GitHub records no digest', err)
        # Without --digests the old rule stands: not listed is not verified.
        self.assertEqual(cli('verify-sums', '--dir', str(self.root), 'studio-update.json')[0], 1)

    def test_a_digest_that_disagrees_is_refused_even_when_listed(self):
        self.release(plan_listed=False, plan_digest='wrong')
        self.assertIn('studio-update.json does not match the digest', self.verify()[2])
        self.release(plan_listed=True, plan_digest='wrong')
        self.assertIn('studio-update.json does not match the digest', self.verify()[2])
        self.release(plan_listed=True, sums_digest='wrong')
        code, _out, err = self.verify()
        self.assertEqual(code, 1)
        self.assertIn('SHA256SUMS does not match the digest', err)

    def test_unreadable_asset_list_is_refused(self):
        self.release(plan_listed=False)
        (self.root / 'assets.json').write_text('')
        self.assertEqual(self.verify()[0], 1)
        (self.root / 'assets.json').write_text('{"message": "Not Found"}')
        self.assertEqual(self.verify()[0], 1)


class GooglePair(Temporary):
    SECRET = 'value-that-must-not-print'

    def test_check_and_copy_never_print_values(self):
        source = self.root / 'source.env'
        source.write_text('OTHER=1\nexport STUDIO_GOOGLE_OAUTH_CLIENT_ID="id-%s"\n'
                          'STUDIO_GOOGLE_OAUTH_CLIENT_SECRET=%s\n' % (self.SECRET, self.SECRET))
        target = self.root / 'private' / 'google.env'
        code, out, err = cli('google-env', 'copy', str(source), str(target))
        self.assertEqual(code, 0)
        self.assertEqual(target.stat().st_mode & 0o777, 0o600)
        self.assertNotIn('OTHER', target.read_text())
        self.assertEqual(cli('google-env', 'check', str(target))[0], 0)
        self.assertEqual(cli('google-env', 'copy', str(source), str(target))[0], 1)  # never overwrites
        os.chmod(str(target), 0o644)
        failures = [cli('google-env', 'check', str(target))]
        os.chmod(str(target), 0o600)
        with open(str(target), 'a') as handle:
            handle.write('EXTRA=1\n')
        failures.append(cli('google-env', 'check', str(target)))
        target.write_text('STUDIO_GOOGLE_OAUTH_CLIENT_ID=x\nSTUDIO_GOOGLE_OAUTH_CLIENT_SECRET=""\n')
        failures.append(cli('google-env', 'check', str(target)))
        failures.append(cli('google-env', 'check', str(self.root / 'absent.env')))
        for code, out, err in failures:
            self.assertEqual(code, 1)
            self.assertNotIn(self.SECRET, out + err)
        self.assertNotIn(self.SECRET, out + err)


class Versions(unittest.TestCase):
    def test_previous_is_the_newest_published_release_below(self):
        releases = json.dumps([{'tagName': 'v1.0.36', 'isDraft': False}, {'tagName': 'v1.0.40', 'isDraft': True},
                               {'tagName': 'v1.0.9', 'isDraft': False}, {'tagName': 'v1.0.38', 'isDraft': False},
                               {'tagName': 'desktop-v2', 'isDraft': False}])
        self.assertEqual(cli('previous', '--version', '1.0.40', stdin=releases)[:2], (0, '1.0.38\n'))
        self.assertEqual(cli('previous', '--version', '1.0.37', stdin=releases)[:2], (0, '1.0.36\n'))
        self.assertEqual(cli('previous', '--version', '1.0.1', stdin=releases)[0], 1)
        self.assertEqual(cli('newer', '1.0.10', '1.0.9')[0], 0)
        self.assertEqual(cli('newer', '1.0.9', '1.0.9')[0], 1)
        self.assertEqual(cli('newer', '1.0', '1.0.9')[0], 1)


class Notes(Temporary):
    def test_verified_public_context(self):
        sha, snapshot = 'a' * 40, 'b' * 40
        pr = {'mergeCommit': {'oid': sha}, 'headRefName': 'fix/2074-viewer',
              'body': 'Do not print this.\r\n## Release note\r\n\r\nReconnect without losing your place.\r\n\r\nPrivate notes.'}
        data = {'app': {'isPrivate': False, 'p91': pr, 'p92': pr},
                'umb': {'isPrivate': False, 'ref': {'target': {'oid': snapshot}}}}
        entries = [{'type': 'tree', 'name': '2074-viewer'}]
        tree = {'repository': {'object': {'entries': entries}}}
        records = [('feat(web): reconnect (#91)', '', '', sha), ('fix: other (#92)', '', '', 'c' * 40)]
        def render():
            with mock.patch.object(release_context, 'query', side_effect=[data, tree]):
                metadata = release_context.public_data([(r[3], r[0]) for r in records])
            return '\n'.join(release_tools.release_sections(records, True, metadata))
        result = render()
        self.assertIn('Reconnect without losing your place.', result)
        self.assertNotIn('Private', result)
        self.assertIn('/persi/pull/91', result)
        self.assertNotIn('/pull/92', result)
        self.assertIn('/tree/' + snapshot + '/.specweave/increments/2074-viewer', result)
        entries[0]['name'] = '2074-t' + '3code'
        self.assertNotIn('/tree/', render())
        self.assertIn('/pull/91', render())
        entries[0]['name'] = '2074-viewer'
        entries.append({'type': 'tree', 'name': '2074-another'})
        self.assertNotIn('/tree/', render())
        entries.pop()
        data['umb']['isPrivate'] = True
        self.assertNotIn('specweave-umb', render())
        data['app']['isPrivate'] = True
        self.assertNotIn('https:', render())

    def test_untrusted_copy_and_fallback(self):
        for unsafe in ['@people', '[link](url)', '<img>', 'https://example.com', '#45', 'x' * 401]:
            pr = {'body': '## Release note\n' + unsafe, 'files': {'nodes': [{'path': 'docs/user/chat-history.md'}]}}
            self.assertEqual(release_context.context('x', pr)[3], 'Updated guides: chat history.')
        self.assertEqual(release_context.context('x', {'body': 'Part of increment 2042-test'})[0], '2042')
        self.assertEqual(release_context.context('x', {'body': '## Summary\nUnreviewed details.'})[3], '')

    def test_future_guides_and_partial_results(self):
        sha = 'a' * 40
        pr = {'mergeCommit': {'oid': sha}, 'headRefName': 'fix/2026-12-27-guides',
              'body': '## Release note\n\nIn 1.3.44 use Settings > Updates on macOS/Linux.',
              'files': {'nodes': [{'path': 'docs/user/updates.md'}]}}
        payload = {'errors': [{'type': 'NOT_FOUND'}], 'data': {
            'app': {'isPrivate': False, 'p42': pr, 'p43': None},
            'umb': {'isPrivate': False, 'ref': None}}}
        response = subprocess.CompletedProcess([], 1, stdout=json.dumps(payload))
        with mock.patch.object(subprocess, 'run', return_value=response):
            metadata = release_context.public_data([(sha, 'docs: update (#42)'), ('b' * 40, 'other (#43)')])
        for title in ('docs: explain updates', 'Add an update guide'):
            result = '\n'.join(release_tools.release_sections([(title + ' (#42)', '', '', sha)], True, metadata))
            self.assertIn('### Guides and docs', result)
            self.assertIn('Settings > Updates on macOS/Linux', result)
            self.assertIn('/pull/42', result)
            self.assertNotIn('Maintenance', result)
            self.assertNotIn('Highlights', result)
        self.assertIsNone(release_context.context(sha, pr)[0])

    def test_internal_docs_stay_in_maintenance(self):
        pr = {'files': {'nodes': [{'path': 'apps/server/AGENTS.md'}]}}
        records = [('docs: update server instructions (#42)', '', '', 'a')]
        result = release_tools.release_sections(records, True, ({'a': ('42', pr)}, {}))
        self.assertIn('<details><summary>Maintenance</summary>', result)
        self.assertNotIn('### Guides and docs', result)
        pr['files'] = {'nodes': None, 'pageInfo': None}
        self.assertEqual(release_context.context('a', pr)[3], '')

    def test_incomplete_files_never_guess_ui_location(self):
        files = {'nodes': [{'path': 'apps/server/src/auth/RpcAuthorization.ts'},
                           {'path': 'apps/web/src/mods/ModApprovalCard.tsx'}]}
        self.assertEqual(release_context.context('x', {'files': files})[3], 'Affected areas: web app, server.')
        files['pageInfo'] = {'hasNextPage': True}
        self.assertEqual(release_context.context('x', {'files': files})[3], '')

    def test_distinct_secondary_changes_and_revert_survive(self):
        records = [('1234: feat: add themes', '', '', 'a'), ('1234: fix: menus', 'Keep menus open', '', 'b'),
                   ('revert: 1234: add fonts', '', '', 'c'), ('1234: feat: add fonts', '', '', 'd')]
        result = '\n'.join(release_tools.release_sections(records, True, ({}, {})))
        self.assertIn('Add themes', result)
        self.assertIn('Keep menus open', result)
        self.assertIn('### Improvements and fixes\n\n- Rolled back “add fonts”', result)
        self.assertEqual(result.count('fonts'), 1)

    def test_real_recent_public_ranges(self):
        cases = [
            ('f573005bc', 'Say exactly when a thread can move (#2113)'),
            ('7afa1796c', "Say that a helper's routine also stops a move, fix archived benchmark paths (#2115)"),
            ('493efd6e5', 'Screen viewer: a designed stage, header and ended, waiting and error states (#2116)'),
            ('a788aa25e', "Screen viewer: a locked machine's notice gets its own mark (#2118)"),
            ('10e7bd671', 'ci: enforce exact-once server shard indices in verdict merge (#2122)'),
        ]
        verified, records = {}, []
        for short, subject in cases:
            sha = next(key for key in release_context.COPY if key.startswith(short))
            verified[sha] = (subject[-5:-1], {})
            records.append((subject, '', '', sha))
        result = '\n'.join(release_tools.release_sections(records, True, (verified, {'2067': 'snapshot'})))
        for text in ('Guide update', 'keep running', 'redirect the routine', 'distinct icon', '/pull/2115',
                     '/pull/2113', 'Increment 2067', 'Maintenance', 'duplicate server test groups'):
            self.assertIn(text, result)
        self.assertEqual(result.count('Increment 2067'), 1)
        self.assertLess(result.index('### Highlights'), result.index('<details>'))
        self.assertEqual(release_tools.public_notes(result), result)

    def test_priority_and_identity(self):
        records = [
            ('fix(web): 1234: repaint button (#11)', '', ''),
            ('1234: feat(web): add themes (#12)', '', ''),
            ('Add themes. (#13)', '', ''),
            ('fix: prevent data loss (#14)', '', ''),
            ('chore: update deps', '', ''),
            ('ci: builds', '', ''),
            ('test: smoke', '', ''),
            ('perf(server): load projects faster', '', ''),
            ('feat: hidden', 'skip', ''),
            ('feat: new layout', '2048: fix(web): Try SpecWithCode offline', 'highlight'),
        ]
        self.assertEqual(release_tools.release_sections(records, True), [
            '### Highlights', '', '- Try Persi offline',
            '- Prevent data loss ([#14](https://github.com/anton-abyzov/persi/pull/14))',
            '- Add themes ([#12](https://github.com/anton-abyzov/persi/pull/12))', '',
            '### Improvements and fixes', '', '- Load projects faster', ''])
        self.assertEqual(release_tools.release_sections(records[4:7]), [])

    def test_reverts_are_not_features(self):
        result = release_tools.release_sections([
            ('revert: 2018: feat: add dark mode (#400)', '', ''),
            ('2018: feat: add dark mode (#399)', '', ''),
            ('Revert "feat: add wallpapers (#123)"', '', ''),
            ('feat: add wallpapers (#123)', '', ''),
        ])
        self.assertEqual(result, ['### Improvements and fixes', '',
                                  '- Rolled back “add dark mode”', '- Rolled back “add wallpapers”', ''])

    def test_squash_rollback_only_links_the_outer_pr(self):
        original = '2018: feat!: add themes (#2090)'
        records = [(f'Revert "{original}" (#2091)', '', ''), (original, '', '')]
        self.assertEqual(release_tools.release_sections(records),
                         ['### Improvements and fixes', '', '- Rolled back “add themes”', ''])
        self.assertEqual(release_tools.release_sections(records, True)[2],
                         '- Rolled back “add themes” ([#2091](https://github.com/anton-abyzov/persi/pull/2091))')
        records[0] = (f'Revert "{original}" (#2091)', 'skip', '')
        self.assertEqual(release_tools.release_sections(records), [])
        self.assertEqual(release_tools.release_sections([('revert: feat!: add themes', '', '')])[0],
                         '### Improvements and fixes')

    def test_priority_override_and_filtering(self):
        result = release_tools.release_sections([
            ('chore!: drop macOS 13 support', '', ''),
            ('refactor: new workspace switcher', '', ' highlight '),
            ('feat!: unfinished', ' skip ', 'highlight'),
            ('fixup! add themes', '', ''), ('squash! add themes', '', ''),
            ('fix(test): flaky login', '', ''), ('fix(evals): tighten checks', '', ''),
        ])
        self.assertEqual(result, ['### Highlights', '', '- Drop macOS 13 support',
                                  '- New workspace switcher', ''])

    def test_brand_and_technical_identifiers(self):
        result = release_tools.release_sections([
            ('fix: macOS preserves ~/.specwithcode and com.specwithcode.ios and specwithcode://thread', '', ''),
            ('fix: Spec With Code supports the `specwithcode` command', '', ''),
        ])
        self.assertIn('- macOS preserves ~/.specwithcode and com.specwithcode.ios and specwithcode://thread', result)
        self.assertIn('- Persi supports the `specwithcode` command', result)

    def test_december_25_range(self):
        # git log --no-merges --format=%s v1.3.35..v1.3.36 (f0dee2308..8f3b79e2a)
        subjects = """Prepare Persi 1.3.36 release
2018: Shared Desktop hosting on Linux, with unlock (#1993)
Keep the working lights moving while the preview has the focus (#2083)
Keep the React Compiler's results between CI web builds (#2080)
Read worktree owners once per hourly clean-up (#2082)
2048: grep patterns are not paths in the eval's folder check (#2081)
Split web tests into 6 shards and server tests into 12 (#2074)
2048: offline agent failure eval (#2078)
2050: smaller tool results for threads, clearer refusals (#2076)
Queue renders in their own gate lane and time every gated run (#2075)
2049: Advisor consults move on when a provider cannot sandbox (#2077)
perf(server): skip rebuilding unchanged linked memory digests (#2072)
2042: Remove two retired coordinator views (#2073)
Clarify where agent sessions may run (#2070)
2041: reduce repeated background work on busy machines (#2069)
Full access: Git work for the task needs no approval (#2068)
2038: detect and link project copies by default
""".splitlines()
        self.assertEqual(len(subjects), 17)
        result = release_tools.release_sections((subject, '', '') for subject in subjects)
        self.assertEqual(result, [
            '### Highlights', '',
            '- Host Shared Desktop on Linux and unlock it from an approved device',
            '- In Full access mode, Git work for the task no longer needs approval',
            '- Persi now detects and links project copies by default', '',
            '### Improvements and fixes', '',
            '- Activity lights keep moving while you work in the preview',
            '- Smaller tool results for threads, clearer refusals',
            '- Advisor tries the next provider if sandboxing is unavailable',
            '- Reduce repeated background work on busy machines', ''])

    def test_subjects_since_the_previous_release_without_the_bump(self):
        repo = self.root / 'repo'
        subprocess.run(GIT + ['init', '-q', str(repo)], check=True, env=GIT_ENV)

        def commit(subject):
            (repo / 'file.txt').write_text(subject)
            subprocess.run(GIT + ['-C', str(repo), 'add', '-A'], check=True, env=GIT_ENV)
            subprocess.run(GIT + ['-C', str(repo), 'commit', '--cleanup=verbatim', '-q', '-m', subject], check=True, env=GIT_ENV)
            return subprocess.run(['git', '-C', str(repo), 'rev-parse', 'HEAD'], check=True, capture_output=True,
                                  text=True, env=GIT_ENV).stdout.strip()

        base = commit('Previous release')
        usage = commit('Show usage per project (#250)')
        # A subject the public notes check refuses never reaches the draft, so a release cut by a
        # workflow does not stop for a hand edit. Assembled so this file passes the same check.
        commit('README: when %s resumes (#251)' % ('T' + '3 Code'))
        commit('Prepare SpecWithCode 1.1.0 release')
        commit('Prepare Persi for offline use')
        commit('feat: internal title (#252)\n\nRelease-note: Share a project\nRelease-priority: highlight')
        commit('feat: unfinished\n\nRelease-note: skip')
        commit('fix: folded (#253)\r\n\r\nRelease-note: First part\r\n  second part\r\nRelease-priority: highlight\r\n')
        head = commit('Prepare Persi 1.2.0 release')
        text = release_tools.notes(repo, head, '1.2.0', base)
        rules = self.root / 'public.json'
        rules.write_text(json.dumps({'deny': ['blocked-slug']}))
        metadata = ({usage: ('250', {'headRefName': 'fix/2074-viewer'})},
                    {'2074': 'https://github.com/example/2074-blocked-slug'})
        with mock.patch.object(release_context, 'public_data', return_value=metadata), mock.patch.dict(
                os.environ, STUDIO_PUBLIC_RULES=str(rules)):
            self.assertEqual(release_tools.notes(repo, head, '1.2.0', base, public_context=True), text)
        with mock.patch.object(release_context, 'public_data', side_effect=subprocess.TimeoutExpired('gh', 10)):
            self.assertEqual(release_tools.notes(repo, head, '1.2.0', base, public_context=True), text)
        with mock.patch.object(release_tools, 'PRIVATE_REPO', 'acme/dev'), mock.patch.object(
                release_context, 'public_data') as fetch:
            self.assertEqual(release_tools.notes(repo, head, '1.2.0', base, public_context=True), text)
            fetch.assert_not_called()
        self.assertNotIn('unfinished', text)
        self.assertIn('### Highlights\n\n- First part second part\n- Share a project\n', text)
        self.assertIn('Share a project ([#252]', release_tools.notes(repo, head, '1.2.0', base, True))
        self.assertNotIn('README', text)
        self.assertEqual(release_tools.public_notes(text), text)
        self.assertNotIn('<!--', text)
        self.assertIn('- Show usage per project\n', text)
        self.assertTrue(text.startswith('## Persi 1.2.0\n'))
        self.assertNotIn('Prepare SpecWithCode', text)
        self.assertNotIn('Prepare Persi 1.2.0 release', text)
        self.assertIn('- Prepare Persi for offline use\n', text)
        self.assertNotIn('Previous release', text)
        self.assertIn('### Verify your download\n', text)
        self.assertIn('install.md#verify-a-download', text)
        self.assertIn('is not in this history', release_tools.notes(repo, head, '1.2.0', 'f' * 40))


class PublicNotes(Temporary):
    def test_private_names_are_replaced_and_private_shapes_refused(self):
        rules = self.root / 'rules.json'
        rules.write_text(json.dumps({'replace': [['Internal Name', 'Public Name']], 'deny': ['never-ship-this']}))
        text = release_tools.public_notes('See anton-abyzov/persi#12 and Internal Name.\n', str(rules))
        self.assertEqual(text, 'See anton-abyzov/persi#12 and Public Name.\n')
        # Two repositories (release.sh's mirror flow): the private name becomes the public one.
        with mock.patch.object(release_tools, 'PRIVATE_REPO', 'acme/product-dev'):
            text = release_tools.public_notes('See acme/product-dev#12.\n', str(rules))
        self.assertEqual(text, 'See anton-abyzov/persi#12.\n')
        # The branch shape is assembled so this file passes the public mirror's own deny check.
        for leak in ('never-ship-this', 'a path /Users/someone/x', 'host 192.168.1.20', 'on Pats-MacBook-Pro',
                     'branch ' + 'codex' + '/0912-thing'):
            with self.assertRaises(release_tools.ToolError):
                release_tools.public_notes('Note: %s\n' % leak, str(rules))
        # Assembled too, so this file passes the mirror's upstream-name check.
        for named in ('Fixes from ' + 'T' + '3 Code', 'Port ' + 'T' + '3 fixes', 'Keep upstream ' + 'names out'):
            with self.assertRaises(release_tools.ToolError):
                release_tools.public_notes('- %s\n' % named, str(rules))
        self.assertEqual(release_tools.public_notes('- Restore thread t3\n', str(rules)), '- Restore thread t3\n')


class ShardFailures(Temporary):
    def summary(self, shards):
        path = self.root / 'shards.json'
        path.write_text(json.dumps({'shards': shards}))
        return str(path)

    def shard(self, index, failed=(), exit_code=None, timed_out=False, signal=None, times=None, log=None):
        report = self.root / ('server-%d.json' % index)
        report.write_text(json.dumps({'testResults': [
            {'name': '/tree/apps/server/' + name, 'startTime': 1000, 'endTime': 1000 + int(1000 * seconds)}
            for name, seconds in (times or {}).items()]}))
        path = self.root / ('server-%d.log' % index)
        if log is None:  # What vitest prints when only test files failed.
            log = (' Test Files  %d failed | 9 passed (%d)\n      Tests  %d failed | 90 passed\n'
                   % (len(failed), len(failed) + 9, len(failed)) if failed else ' Test Files  9 passed (9)\n')
        path.write_text(log)
        return {'index': index, 'exitCode': (1 if failed else 0) if exit_code is None else exit_code,
                'timedOut': timed_out, 'signal': signal, 'failedFiles': list(failed), 'report': str(report),
                'log': str(path)}

    def test_failed_files_with_their_seconds(self):
        path = self.summary([self.shard(1, ['src/a.test.ts'], times={'src/a.test.ts': 17.2}),
                             self.shard(2), self.shard(3, ['src/b.test.ts'])])
        self.assertEqual(release_tools.shard_failures(path, 5), [('src/a.test.ts', 17), ('src/b.test.ts', 0)])
        self.assertEqual(cli('shard-failures', '--summary', path, '--names'), (0, 'src/a.test.ts\nsrc/b.test.ts\n', ''))

    def test_nothing_to_retry_after_a_crash_a_timeout_or_too_many_files(self):
        crashed = self.summary([self.shard(1, [], exit_code=1), self.shard(2, ['src/a.test.ts'])])
        self.assertEqual(release_tools.shard_failures(crashed, 5), [])
        timed_out = self.summary([self.shard(1, ['src/a.test.ts'], timed_out=True)])
        self.assertEqual(release_tools.shard_failures(timed_out, 5), [])
        many = self.summary([self.shard(1, ['src/%d.test.ts' % n for n in range(6)])])
        self.assertEqual(release_tools.shard_failures(many, 5), [])
        self.assertEqual(release_tools.shard_failures(self.summary([self.shard(1)]), 5), [])

    def test_nothing_to_retry_when_the_shard_failed_for_more_than_its_files(self):
        # Vitest's JSON report marks the file an unhandled rejection came from as passed; a retry
        # of the failed file alone would pass and hide the error.
        unhandled = ('\u23af\u23af Unhandled Errors \u23af\u23af\nVitest caught 1 unhandled error during the test run.\n'
                     '\x1b[2m Test Files \x1b[22m 1 failed | 1 passed (2)\n      Tests  1 failed | 1 passed (2)\n'
                     '     Errors  1 error\n')
        self.assertEqual(release_tools.shard_failures(
            self.summary([self.shard(1, ['src/a.test.ts'], log=unhandled)]), 5), [])
        errors_only = ' Test Files  1 failed | 1 passed (2)\n     Errors  2 errors\n'
        self.assertEqual(release_tools.shard_failures(
            self.summary([self.shard(1, ['src/a.test.ts'], log=errors_only)]), 5), [])
        mismatch = ' Test Files  2 failed | 7 passed (9)\n'
        self.assertEqual(release_tools.shard_failures(
            self.summary([self.shard(1, ['src/a.test.ts'], log=mismatch)]), 5), [])
        no_summary = self.shard(1, ['src/a.test.ts'], log='killed before the summary\n')
        self.assertEqual(release_tools.shard_failures(self.summary([no_summary]), 5), [])
        missing = self.shard(1, ['src/a.test.ts'])
        missing['log'] = str(self.root / 'none.log')
        self.assertEqual(release_tools.shard_failures(self.summary([missing]), 5), [])
        colored = '\x1b[2m Test Files \x1b[22m \x1b[1m\x1b[31m1 failed\x1b[39m\x1b[22m | 8 passed (9)\n'
        self.assertEqual(release_tools.shard_failures(
            self.summary([self.shard(1, ['src/a.test.ts'], log=colored)]), 5), [('src/a.test.ts', 0)])


class StageOneOrder(Temporary):
    def secs(self, attempt, name, value, age):
        path = self.root / 'stage1' / attempt / (name + '.secs')
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text('%d\n' % value)
        os.utime(str(path), (1000000 - age, 1000000 - age))

    def test_longest_first_by_the_newest_time(self):
        self.secs('old', 'fleet', 10, age=100)
        self.secs('new', 'fleet', 109, age=1)
        self.secs('new', 'apps_web', 90, age=1)
        self.secs('new/try-1', 'scripts', 500, age=1)  # A first try is not a job's time.
        history = release_tools.stage1_history([str(self.root / 'stage1'), str(self.root / 'missing')])
        self.assertEqual(history, {'fleet': 109, 'apps_web': 90})
        self.assertEqual(release_tools.stage1_order(['scripts', 'apps_web', 'tiny', 'fleet'], history),
                         ['fleet', 'apps_web', 'scripts', 'tiny'])

    def test_newest_fleet_results(self):
        for attempt, age in (('a', 50), ('b', 5)):
            summary = self.root / 'stage1' / attempt / 'fleet' / 'summary.txt'
            summary.parent.mkdir(parents=True)
            summary.write_text('TEST RESULT SECS\n')
            os.utime(str(summary), (1000000 - age, 1000000 - age))
        self.assertEqual(release_tools.stage1_fleet_dirs([str(self.root / 'stage1')]),
                         [str(self.root / 'stage1/b/fleet'), str(self.root / 'stage1/a/fleet')])

    def test_a_relative_history_gives_absolute_fleet_folders(self):
        # release.sh passes them on to run-tests.sh, which runs in the test tree, not here.
        summary = self.root / 'stage1' / 'a' / 'fleet' / 'summary.txt'
        summary.parent.mkdir(parents=True)
        summary.write_text('TEST RESULT SECS\n')
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(str(self.root))
        code, out, _err = cli('stage1-fleet-dirs', '--history', 'stage1', '--history', 'missing')
        self.assertEqual(code, 0)
        self.assertTrue(os.path.isabs(out.strip()), out)
        self.assertEqual(os.path.realpath(out.strip()), os.path.realpath(str(summary.parent)))


class Retries(Temporary):
    def test_flakes_are_summarised_and_a_repeat_is_named(self):
        stages, retries = self.root / 'stages.jsonl', self.root / 'retries.jsonl'
        release_tools.timing_record(stages, 'stage1', 0, 160, 'ok', 'abc', 1)
        release_tools.timing_retry(retries, 'stage1', 'fleet', 109, 65, 'passed', '/s/try-1/fleet.log', 'test-reap.py', 'abc', 1)
        release_tools.timing_retry(retries, 'server', 'src/a.test.ts', 17, 9, 'failed', '/s/shards.json', '', 'abc', 1)
        summary = release_tools.timing_summary(stages, '1.2.0', retries)
        by_stage = dict((stage['stage'], stage) for stage in summary['stages'])
        self.assertEqual((by_stage['stage1']['flakes'], by_stage['stage1']['retriesFailed']), (1, 0))
        self.assertEqual((by_stage['server']['flakes'], by_stage['server']['retriesFailed']), (0, 1))
        self.assertEqual(len(summary['retries']), 2)
        previous = {'version': '1.1.0', 'stages': [], 'retries': [{'stage': 'stage1', 'job': 'fleet', 'result': 'passed'}]}
        lines, _slower = release_tools.timing_compare(summary, previous)
        text = '\n'.join(lines)
        self.assertIn('1 flake: fleet', text)
        self.assertIn('FLAKY (passed only on retry): stage1/fleet 109s then 65s, first try /s/try-1/fleet.log (test-reap.py)', text)
        self.assertIn('REPEAT FLAKE: stage1/fleet also flaked in 1.1.0', text)
        self.assertIn('Failed again on retry: server/src/a.test.ts', text)
        lines, _slower = release_tools.timing_compare(summary, {'version': '1.0.9', 'stages': []})
        self.assertNotIn('REPEAT FLAKE', '\n'.join(lines))
        self.assertEqual(release_tools.timing_summary(stages, '1.2.0', str(self.root / 'none.jsonl'))['retries'], [])
        self.assertEqual([entry['job'] for entry in release_tools.timing_retries(retries, 'server', 'abc')], ['src/a.test.ts'])

    def test_flakes_of_one_attempt(self):
        # A candidate's server suite can run twice; server-wait names only the flakes of the run it waited for.
        retries = self.root / 'retries.jsonl'
        release_tools.timing_retry(retries, 'server', 'src/a.test.ts', 17, 9, 'passed', '/s/1/shards.json', '', 'abc', 1)
        release_tools.timing_retry(retries, 'server', 'src/b.test.ts', 12, 8, 'passed', '/s/2/shards.json', '', 'abc', 2)
        self.assertEqual([entry['job'] for entry in release_tools.timing_retries(retries, 'server', 'abc', 'passed', 2)],
                         ['src/b.test.ts'])
        query = ('timing', 'retries', '--file', str(retries), '--stage', 'server', '--sha', 'abc', '--result', 'passed')
        self.assertEqual(cli(*query, '--attempt', '1'), (0, 'src/a.test.ts\n', ''))
        self.assertEqual(cli(*query, '--attempt', '3'), (0, '', ''))
        self.assertEqual(cli(*query), (0, 'src/a.test.ts\nsrc/b.test.ts\n', ''))
        # record still counts a left-out --attempt as the first.
        stages = self.root / 'stages.jsonl'
        self.assertEqual(cli('timing', 'record', '--file', str(stages), '--stage', 'server', '--start', '0', '--end', '5',
                             '--status', 'ok')[0], 0)
        self.assertEqual(json.loads(stages.read_text())['attempt'], 1)


if __name__ == '__main__':
    unittest.main()
