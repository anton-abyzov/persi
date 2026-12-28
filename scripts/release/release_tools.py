#!/usr/bin/env python3
"""Small, testable pieces of scripts/release/release.sh that bash 3.2 does badly.

    packages ROOT                          workspace packages with a test script, minus the root
                                           and apps/server, as "dir<TAB>name" lines
    sums --dir D --out F NAME...           SHA256SUMS for NAME... in D (--append adds lines)
    verify-sums --dir D [--digests F] NAME...
                                           NAME... are listed in D/SHA256SUMS and match it; with
                                           F (a release's assets as JSON, name and digest), a
                                           NAME the sums leave out may match GitHub's sha256 for it
    google-env check FILE                  FILE holds exactly the Google OAuth pair, mode 600
    google-env copy SOURCE FILE            copy only that pair from SOURCE into a new FILE
    previous --version V                   newest published X.Y.Z below V from `gh release list
                                           --json tagName,isDraft` on stdin
    newer A B                              exit 0 when version A is above B
    notes --repo R --to SHA --version V --out F [--base SHA] [--refs] [--public-context]
                                           draft release notes from commit subjects
    public-notes --in F --out F [--rules F]
                                           notes with the private repository renamed and the
                                           public mirror's deny list checked
    timing record|summary|compare ...      per-stage timings and the regression table
    json-get FILE KEY / json-set FILE KEY=VALUE...

Nothing here prints a secret: google-env reports only whether the two names are present.
"""
import argparse
import hashlib
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile

import release_context

SEMVER = re.compile(r'(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)')
BUMP_SUBJECT = re.compile(r'Prepare (?:Persi|SpecWithCode) %s release' % SEMVER.pattern)
GOOGLE_KEYS = ('STUDIO_GOOGLE_OAUTH_CLIENT_ID', 'STUDIO_GOOGLE_OAUTH_CLIENT_SECRET')
# One repository, developed and released in public, as release.sh: RELEASE_PRIVATE_REPO and
# RELEASE_PUBLIC_REPO set apart bring back the mirror's name mapping in the public notes.
# A workflow run uses the name it runs under, before and after the rename to anton-abyzov/persi.
PRODUCT_REPOS = ('anton-abyzov/persi', 'anton-abyzov/specwithcode')
PRODUCT_REPO = (os.environ.get('GITHUB_REPOSITORY')
                if os.environ.get('GITHUB_REPOSITORY') in PRODUCT_REPOS else PRODUCT_REPOS[0])
PUBLIC_REPO = os.environ.get('RELEASE_PUBLIC_REPO') or PRODUCT_REPO
PRIVATE_REPO = os.environ.get('RELEASE_PRIVATE_REPO') or PUBLIC_REPO
# The shapes scripts/public-mirror/publish.mjs refuses (BUILT_IN_DENY), written generally so
# this file can itself be mirrored: home folders, private LAN addresses, Mac host names and
# internal increment branches.
PUBLIC_DENY = (re.compile(r'/Users/[^/\s]+/'), re.compile(r'\b192\.168\.\d+\.\d+\b'),
               re.compile(r'\b[A-Za-z]+s-MacBook', re.I), re.compile(r'\b(?:codex|claude)/\d{4}-'))
# The public notes never name the product the code base started from. The pattern is
# assembled from parts so this file passes the public mirror's own name check.
_ROOT = 't' + '3'
PUBLIC_UPSTREAM_NAME = re.compile(
    r'ping' + r'dotgg|%sdotgg|%s\.gg|%s[._-]?(?:code|chat|tools|connect)' % (_ROOT, _ROOT, _ROOT)
    + r'|(?<![a-z0-9])%s\s(?:code|chat|tools|connect)' % _ROOT
    + r'|(?-i:(?<![A-Za-z0-9_])%s(?![A-Za-z0-9_]))' % _ROOT.upper()
    + r'|\bupstream (?:names?|research|fixes|code)\b', re.I)
SERVER_DIR = 'apps/server'


class ToolError(Exception):
    pass


def version(text):
    match = SEMVER.fullmatch(text or '')
    return tuple(int(part) for part in match.groups()) if match else None


def write_atomic(path, data, mode=0o644):
    path = pathlib.Path(path)
    descriptor, temporary = tempfile.mkstemp(prefix='.' + path.name + '.', dir=str(path.parent))
    try:
        with os.fdopen(descriptor, 'wb') as handle:
            handle.write(data)
        os.chmod(temporary, mode)
        os.replace(temporary, str(path))
    except BaseException:
        if os.path.lexists(temporary):
            os.unlink(temporary)
        raise


# ---------------------------------------------------------------- workspace packages

def workspace_globs(root):
    """The `packages:` list of pnpm-workspace.yaml (a plain block list, as this repo writes it)."""
    globs, inside = [], False
    for line in (root / 'pnpm-workspace.yaml').read_text().splitlines():
        if re.match(r'^packages:\s*$', line):
            inside = True
            continue
        if inside:
            match = re.match(r'^\s+-\s+["\']?([^"\'#]+?)["\']?\s*$', line)
            if match:
                globs.append(match.group(1))
            elif line.strip() and not line.startswith(' '):
                break
    if not globs:
        raise ToolError('pnpm-workspace.yaml lists no packages')
    return globs


def packages(root):
    """[(dir, name)] of workspace packages with a test script, except the root and the server,
    and the server's entry, so a caller can check nothing was left out."""
    root = pathlib.Path(root).resolve()
    found = []
    for pattern in workspace_globs(root):
        if pattern.startswith('!'):
            continue
        candidates = sorted(root.glob(pattern)) if any(ch in pattern for ch in '*?[') else [root / pattern]
        for directory in candidates:
            manifest = directory / 'package.json'
            if not manifest.is_file() or 'node_modules' in directory.parts:
                continue
            data = json.loads(manifest.read_text())
            if isinstance(data.get('scripts'), dict) and data['scripts'].get('test'):
                found.append((directory.relative_to(root).as_posix(), data.get('name') or directory.name))
    found = sorted(dict.fromkeys(found))
    if SERVER_DIR not in [directory for directory, _name in found]:
        raise ToolError('%s has no test script; the server stage would test nothing' % SERVER_DIR)
    return [entry for entry in found if entry[0] != SERVER_DIR]


# ---------------------------------------------------------------- SHA256SUMS

def sha256(path):
    digest = hashlib.sha256()
    with open(str(path), 'rb') as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b''):
            digest.update(chunk)
    return digest.hexdigest()


def read_sums(path):
    sums = {}
    for line in pathlib.Path(path).read_text().splitlines():
        if not line.strip():
            continue
        match = re.fullmatch(r'([0-9a-fA-F]{64}) [ *](\S+)', line)
        if not match or match.group(2) in sums:
            raise ToolError('%s has a malformed or repeated line' % path)
        sums[match.group(2)] = match.group(1).lower()
    return sums


def write_sums(directory, out, names, append=False):
    directory = pathlib.Path(directory)
    existing = read_sums(out) if append and pathlib.Path(out).exists() else {}
    lines = ['%s  %s' % (digest, name) for name, digest in existing.items()]
    for name in names:
        if name in existing:
            raise ToolError('%s is already listed' % name)
        if '/' in name or not (directory / name).is_file():
            raise ToolError('%s is not a file in %s' % (name, directory))
        lines.append('%s  %s' % (sha256(directory / name), name))
    write_atomic(out, ('\n'.join(lines) + '\n').encode(), 0o644)


def read_digests(path):
    """{name: sha256} from a release's assets as `gh api .../releases/tags/<tag> --jq
    '[.assets[] | {name, digest}]'` writes them (or the whole release object). GitHub records a
    "sha256:<hex>" digest for each asset it stores; an asset without one is left out."""
    try:
        data = json.loads(pathlib.Path(path).read_text() or 'null')
    except ValueError:
        raise ToolError('%s is not JSON' % path) from None
    if isinstance(data, dict):
        data = data.get('assets')
    if not isinstance(data, list):
        raise ToolError('%s does not list the release assets' % path)
    digests = {}
    for asset in data:
        if not isinstance(asset, dict) or not isinstance(asset.get('name'), str):
            raise ToolError('%s has a malformed asset' % path)
        match = re.fullmatch(r'sha256:([0-9a-fA-F]{64})', asset.get('digest') or '')
        if match:
            digests[asset['name']] = match.group(1).lower()
    return digests


def verify_sums(directory, names, digests=None):
    """Checks NAME... in `directory` against its SHA256SUMS. With `digests` (read_digests), every
    file GitHub has a digest for must match it too, and a NAME the sums do not list is accepted
    only on that digest. Returns a note for each file accepted that way; never accepts a file
    nothing vouches for."""
    directory = pathlib.Path(directory)
    sums = read_sums(directory / 'SHA256SUMS')
    notes = []
    if digests is not None and 'SHA256SUMS' in digests and sha256(directory / 'SHA256SUMS') != digests['SHA256SUMS']:
        raise ToolError('SHA256SUMS does not match the digest GitHub recorded for it')
    for name in names:
        actual = sha256(directory / name)
        if digests is not None and name in digests and actual != digests[name]:
            raise ToolError('%s does not match the digest GitHub recorded for it' % name)
        if name in sums:
            if actual != sums[name]:
                raise ToolError('%s does not match SHA256SUMS' % name)
        elif digests is not None and name in digests:
            notes.append('%s is not listed in SHA256SUMS; it matches the sha256 digest GitHub recorded '
                         'for the asset, so it is used' % name)
        elif digests is not None:
            raise ToolError('%s is not listed in SHA256SUMS and GitHub records no digest for it, so nothing '
                            'vouches for these bytes; add its line to that release\'s SHA256SUMS from a copy '
                            'you trust, or give --previous a release that lists it' % name)
        else:
            raise ToolError('%s is not listed in SHA256SUMS' % name)
    return notes


# ---------------------------------------------------------------- Google OAuth pair

def google_lines(path):
    pairs = {}
    for line in pathlib.Path(path).read_text().splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith('#'):
            continue
        key = stripped.split('=', 1)[0].replace('export ', '').strip()
        pairs.setdefault(key, []).append(stripped)
    return pairs


def google_check(path):
    path = pathlib.Path(path)
    if not path.is_file():
        raise ToolError('%s is missing' % path)
    if path.stat().st_mode & 0o077:
        raise ToolError('%s must be mode 600' % path)
    pairs = google_lines(path)
    for key in GOOGLE_KEYS:
        values = pairs.get(key, [])
        if len(values) != 1 or not values[0].split('=', 1)[1].strip().strip('"\''):
            raise ToolError('%s must set %s exactly once, non-empty' % (path, key))
    others = sorted(set(pairs) - set(GOOGLE_KEYS))
    if others:
        raise ToolError('%s holds %d other variable(s); keep only the Google OAuth pair' % (path, len(others)))


def google_copy(source, target):
    target = pathlib.Path(target)
    if target.exists():
        raise ToolError('%s already exists' % target)
    pairs = google_lines(source)
    lines = []
    for key in GOOGLE_KEYS:
        if len(pairs.get(key, [])) != 1:
            raise ToolError('%s does not set %s exactly once' % (source, key))
        lines.append(pairs[key][0].replace('export ', '', 1))
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    write_atomic(target, ('\n'.join(lines) + '\n').encode(), 0o600)


# ---------------------------------------------------------------- release notes

# Optional commit trailers: Release-note: <public sentence> or "skip",
# Release-priority: highlight. Without them prefer outcomes over implementation work.
PREFIX = re.compile(
    r'^(?:(?P<id>\d{4,})|(?P<kind>feat|feature|fix|perf|revert|chore|build|ci|docs|test|'
    r'refactor|style|release|maintenance)(?:\((?P<scope>[^)]*)\))?(?P<breaking>!)?):\s*', re.I)
INTERNAL = re.compile(
    r'\b(?:CI|sharding|shards?|evals?|test suite|gate lane|gated run|worktree owners|linked memory digests|'
    r'retired .+ views|review round|lint|typecheck|dependabot)\b|'
    r'^(?:clarify where agent sessions may run|tests?|format|refactor|bump|update dependencies|merge branch)\b|^(?:fixup|squash)!(?:\s|$)|'
    r'^(?:cover|add|fix|update|split)\b.*\btests?\b', re.I)
SEVERE = re.compile(r'\b(?:data loss|lost work|crash(?:es|ing)?|security fix|corruption)\b', re.I)
NEW = re.compile(r'^(?:add|introduce|enable|support|allow|launch|bring)\b|'
                 r'\b(?:by default|needs no approval|hosting on|new setting)\b', re.I)


def unpack_title(title):
    fields = {}
    while True:
        prefix = PREFIX.match(title)
        if not prefix:
            return title.strip(), fields
        if (prefix.group('kind') or '').lower() == 'revert':
            fields['reverted'] = True
        fields.update({k: v.lower() for k, v in prefix.groupdict().items() if v})
        title = title[prefix.end():]


# Reviewed wording for older titles without trailers. Match exactly so a similar
# future change never inherits a claim about permissions or device support.
EDITORIAL_COPY = {
    'Shared Desktop hosting on Linux, with unlock':
        'Host Shared Desktop on Linux and unlock it from an approved device',
    'Full access: Git work for the task needs no approval':
        'In Full access mode, Git work for the task no longer needs approval',
    'Keep the working lights moving while the preview has the focus':
        'Activity lights keep moving while you work in the preview',
    'Advisor consults move on when a provider cannot sandbox':
        'Advisor tries the next provider if sandboxing is unavailable',
}


def release_sections(records, refs=False, metadata=None):
    rich = metadata is not None
    verified, links = metadata or ({}, {})
    candidates = []
    rolled_back = set()
    for subject, copy, priority, *identity in records:
        sha = identity[0] if identity else ''
        number, pull = verified.get(sha, (None, {}))
        subject, copy, priority = subject.strip(), copy.strip(), priority.strip()
        # A squash-merged revert can have two PRs. Only the outer one
        # belongs to the rollback, the inner one is part of the original title.
        pr = re.search(r'\s*\(#(\d+)\)$', subject)
        title, fields = unpack_title(subject[:pr.start()] if pr else subject)
        quoted = re.fullmatch(r'Revert "(.+)"', title, re.I)
        if not quoted and fields.get('reverted'):
            quoted = re.fullmatch(r'"(.+)"', title)
        if quoted:
            original = re.sub(r'\s*\(#\d+\)$', '', quoted.group(1))
            title, inner = unpack_title(original)
            fields = {**inner, **fields, 'reverted': True}
        kind = fields.get('kind')
        override = priority.lower() == 'highlight' or (fields.get('breaking') and not fields.get('reverted'))
        # Newest first: a rollback must also suppress the original in this range.
        if title.casefold() in rolled_back or (rich and re.match(r'^(?:fixup|squash)!', title, re.I)):
            continue
        if fields.get('reverted'):
            rolled_back.add(title.casefold())
        if BUMP_SUBJECT.fullmatch(title) or copy.lower() == 'skip' or PUBLIC_UPSTREAM_NAME.search(subject):
            continue
        increment = fields.get('id')
        detail = ''
        category = ''
        if rich and number and not fields.get('reverted'):
            inferred, category, headline, detail = release_context.context(sha, pull)
            increment = increment or inferred
            if PUBLIC_UPSTREAM_NAME.search(detail) or any(pattern.search(detail) for pattern in PUBLIC_DENY):
                detail = ''
            detail = re.sub(r'(?i)spec\s*with\s*code', 'Persi', detail)
            if not copy and headline:
                title = headline
            if not priority and category == 'highlight':
                override = True
        if rich and kind == 'docs' and detail and not category and not detail.startswith('Affected areas:'):
            category = 'guide'
        if copy:
            title, _ = unpack_title(re.sub(r'\s*\(#\d+\)$', '', copy))
        elif not override and category not in ('guide', 'highlight') and (kind in ('chore', 'build', 'ci', 'docs', 'test', 'refactor', 'style', 'maintenance', 'release')
              or fields.get('scope') in ('ci', 'test', 'tests', 'eval', 'evals', 'build') or INTERNAL.search(title)):
            if not rich or not number:
                continue
            category = 'maintenance'
        if not title or PUBLIC_UPSTREAM_NAME.search(title):
            continue
        # Brand prose only. Preserve paths, package names and inline code.
        title = re.sub(r'`[^`]*`|(?<![\w./-])spec\s*with\s*code(?![\w/-]|\.\w|://)',
                       lambda m: m[0] if m[0].startswith('`') else 'Persi', title, flags=re.I)
        if fields.get('reverted') and not copy:
            title = f'Rolled back “{title}”'
        if category == 'maintenance' and not override:
            rank = 5
        elif category == 'guide' and not override:
            rank = 6
        elif override:
            rank = 0
        elif fields.get('reverted'):
            rank = 3
        elif SEVERE.search(title):
            rank = 1
        elif kind in ('feat', 'feature') or NEW.search(title):
            rank = 2
        else:
            rank = 3 if copy or kind in ('fix', 'perf') else 4
        if not copy and not fields.get('reverted'):
            title = EDITORIAL_COPY.get(title, title)
            title = re.sub(r'^detect and link (.+) by default$', r'Persi now detects and links \1 by default', title)
            title = re.sub(r'^skip rebuilding unchanged (.+)$', r'Reuse unchanged \1', title)
        if not rich:
            number = pr.group(1) if pr else None
        candidates.append((rank, increment, title, number, detail, bool(fields.get('reverted')),
                           bool(copy) or sha not in release_context.COPY))

    # Git supplies newest first. Stable ties keep the most recent description.
    groups, by_key = [], {}
    for rank, increment, title, pr, detail, reverted, retain_title in sorted(candidates, key=lambda item: item[0]):
        key = ' '.join(title.casefold().rstrip('.').split())
        section = rank if rank >= 5 else 0
        keys = [('title', key, section, reverted)]
        if increment:
            keys.append(('increment', increment, section, reverted))
        if pr:
            keys.append(('pr', pr))
        group = next((by_key[k] for k in keys if k in by_key), None)
        if group is None:
            if title.split()[0].islower():
                title = title[0].upper() + title[1:]
            group = (rank, title, [], [])
            groups.append(group)
        elif not rich:
            continue
        for k in keys:
            by_key[k] = group
        details, references = group[2:]
        if rich and retain_title and group[1].casefold() != title.casefold() and title not in details:
            details.append(title)
        if detail and detail not in details and detail.casefold() != key:
            details.append(detail)
        if refs and pr and PRIVATE_REPO.lower() == PUBLIC_REPO.lower():
            repo = release_context.APP if rich else PUBLIC_REPO
            link = f'[#{pr}](https://github.com/{repo}/pull/{pr})'
            if link not in references:
                references.append(link)
        if links.get(increment):
            try:
                public_notes(links[increment])
            except ToolError:
                continue
            link = f'[Increment {increment}]({links[increment]})'
            if link not in references:
                references.append(link)

    sections = {'Highlights': [], 'Improvements and fixes': [], 'Guides and docs': []}
    maintenance = []
    for rank, title, details, references in groups:
        line = '- ' + (f'**{title}**' if details else title)
        if references:
            references.sort(key=lambda ref: ref.startswith('[Increment'))
            line += ' (' + ', '.join(references) + ')'
        for detail in details:
            line += '\n  - ' + detail
        if rank == 5:
            maintenance.append(line)
        elif rank == 6:
            sections['Guides and docs'].append(line)
        else:
            sections['Highlights' if rank <= 2 else 'Improvements and fixes'].append(line)
    lines = [line for heading, bullets in sections.items() if bullets for line in ['### ' + heading, '', *bullets, '']]
    if maintenance:
        lines.extend(['<details><summary>Maintenance</summary>', '', *maintenance, '', '</details>', ''])
    return lines


def notes(repo, to, release, base=None, refs=False, public_context=False):
    lines = ['## Persi %s' % release, '']
    if base:
        fmt = '%s%x00%(trailers:key=Release-note,valueonly,unfold,separator=%x20)%x00' \
              '%(trailers:key=Release-priority,valueonly,unfold,separator=%x20)%x00%H'
        log = subprocess.run(['git', '-C', str(repo), 'log', '--no-merges', '-z', '--format=' + fmt, '%s..%s' % (base, to)],
                             capture_output=True, text=True, env=dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull))
        if log.returncode != 0:
            lines.extend(['<!-- %s is not in this history; write the notes by hand. -->' % base[:12], ''])
        else:
            # Git terminates each three-field record with NUL. Folded trailers
            # may still contain CR/LF, so line boundaries are not record boundaries.
            fields = [re.sub(r'[\r\n]\s*', ' ', value) for value in log.stdout.split('\0')]
            records = list(zip(*[iter(fields)] * 4))
            metadata = None
            if public_context and PRIVATE_REPO.lower() == PUBLIC_REPO.lower() and PUBLIC_REPO.lower() in PRODUCT_REPOS:
                try:
                    metadata = release_context.public_data([(sha, subject) for subject, _, _, sha in records])
                    sections = release_sections(records, True, metadata)
                    # Validate generated enrichment before saving. The publication gate
                    # still checks the final draft, including any manual edits.
                    public_notes('\n'.join(lines + sections + VERIFY_NOTES), os.getenv('STUDIO_PUBLIC_RULES'))
                except (ToolError, OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError, AttributeError):
                    print('Release metadata unavailable. Using local commit notes.', file=sys.stderr)
                    metadata = None
            if metadata is None:
                sections = release_sections(records, refs)
            elif sum(map(len, sections)) > 100000:
                # Leave space for promotion and the installer checksums.
                sections = release_sections(records, refs)
            lines.extend(sections)
    return '\n'.join(lines + VERIFY_NOTES) + '\n'


# Every release's notes end with how to check a download; release-windows-linux.yml adds the
# SHA-256 of each installer under it once the Windows and Linux files are attached.
VERIFY_NOTES = [
    '### Verify your download',
    '',
    '- macOS: signed with an Apple Developer ID and notarized (`spctl -a -vv /Applications/Persi.app`).',
    '- Windows: signed by EasyChamp, Inc. with Azure Trusted Signing (`Get-AuthenticodeSignature .\\Persi-<version>-x64.exe`).',
    '- Linux: each AppImage and .deb has a GPG signature (`.asc`) by `specwithcode-release-key.asc`.',
    '- Every file: SHA-256 in `SHA256SUMS` (macOS, CLI) and `SHA256SUMS-windows-linux` (signed, `.asc`), and a build provenance attestation (`gh attestation verify <file> --owner anton-abyzov`).',
    '',
    'Steps: https://github.com/anton-abyzov/persi/blob/main/docs/user/install.md#verify-a-download',
]


def public_notes(text, rules=None):
    replacements = [(PRIVATE_REPO, PUBLIC_REPO)] if PRIVATE_REPO.lower() != PUBLIC_REPO.lower() else []
    deny = []
    if rules and pathlib.Path(rules).is_file():
        data = json.loads(pathlib.Path(rules).read_text())
        replacements = list(data.get('replace') or []) + replacements
        deny = [value.lower() for value in data.get('deny') or [] if value]
    for old, new in replacements:
        text = re.sub(re.escape(old), new, text, flags=re.I)
    lower = text.lower()
    leaks = sum(1 for value in deny + [old.lower() for old, _new in replacements] if value and value in lower)
    leaks += sum(1 for pattern in PUBLIC_DENY if pattern.search(text))
    if leaks:
        raise ToolError('The public notes still hold %d private value(s); edit notes.md' % leaks)
    named = [line for line in text.splitlines() if PUBLIC_UPSTREAM_NAME.search(line)]
    if named:
        raise ToolError('The public notes name the original code base; edit notes.md:\n' + '\n'.join(named))
    return text


# ---------------------------------------------------------------- timings

def timing_record(path, stage, start, end, status, sha, attempt):
    entry = {'stage': stage, 'start': int(start), 'end': int(end), 'seconds': int(end) - int(start),
             'status': status, 'sha': sha, 'attempt': int(attempt)}
    with open(str(path), 'a') as handle:  # One short line per write: appends do not interleave.
        handle.write(json.dumps(entry, sort_keys=True) + '\n')


def timing_attempts(path, stage):
    """The attempt number the next run of `stage` gets: one more than the runs recorded."""
    count = 0
    if pathlib.Path(path).exists():
        for line in pathlib.Path(path).read_text().splitlines():
            if line.strip() and json.loads(line).get('stage') == stage:
                count += 1
    return count + 1


def timing_retry(path, stage, job, first, retry, result, log, detail, sha, attempt):
    """One retry of a failed stage-1 job or server file, apart from stages.jsonl (whose lines
    count each stage's attempts)."""
    entry = {'stage': stage, 'job': job, 'firstSeconds': int(first), 'retrySeconds': int(retry),
             'result': result, 'log': log, 'detail': detail or '', 'sha': sha, 'attempt': int(attempt)}
    with open(str(path), 'a') as handle:
        handle.write(json.dumps(entry, sort_keys=True) + '\n')


def read_lines(path):
    """The JSON objects of a .jsonl file, or none when it does not exist."""
    entries = []
    if path and pathlib.Path(path).exists():
        for line in pathlib.Path(path).read_text().splitlines():
            if line.strip():
                entries.append(json.loads(line))
    return entries


def timing_retries(path, stage=None, sha=None, result=None, attempt=None):
    """The retries of one stage, candidate, result and attempt (each when given): a candidate can
    run a stage more than once, and each attempt retries files of its own."""
    return [entry for entry in read_lines(path)
            if (stage is None or entry.get('stage') == stage) and (sha is None or entry.get('sha') == sha)
            and (result is None or entry.get('result') == result)
            and (attempt is None or entry.get('attempt') == attempt)]


def timing_summary(path, release, retries=None):
    entries = read_lines(path)
    stages, order = {}, []
    for entry in entries:
        name = entry['stage']
        if name not in stages:
            order.append(name)
            stages[name] = {'stage': name, 'seconds': None, 'status': None, 'attempts': 0, 'totalSeconds': 0}
        record = stages[name]
        record['attempts'] += 1
        record['totalSeconds'] += entry['seconds']
        record['status'] = entry['status']
        if entry['status'] == 'ok':
            record['seconds'] = entry['seconds']
    wall = (max(e['end'] for e in entries) - min(e['start'] for e in entries)) if entries else 0
    tried = read_lines(retries)
    for entry in tried:  # A retry inside a stage still running has no stages.jsonl line yet.
        if entry['stage'] not in stages:
            order.append(entry['stage'])
            stages[entry['stage']] = {'stage': entry['stage'], 'seconds': None, 'status': None, 'attempts': 0,
                                      'totalSeconds': 0}
    for record in stages.values():
        mine = [entry for entry in tried if entry['stage'] == record['stage']]
        record['flakes'] = sum(1 for entry in mine if entry['result'] == 'passed')
        record['retriesFailed'] = len(mine) - record['flakes']
    return {'schemaVersion': 1, 'version': release, 'wallSeconds': wall, 'stages': [stages[name] for name in order],
            'retries': tried}


def timing_compare(current, previous, threshold=25.0, minimum=10):
    """Lines of the stage table and the names of stages slower than the threshold (and by at
    least `minimum` seconds, so a 2s stage taking 3s is not a regression)."""
    before = {stage['stage']: stage for stage in (previous or {}).get('stages', [])}
    title = 'Stage timings for %s, compared with %s' % (
        current.get('version'), previous.get('version') if previous else 'nothing (no previous stages.json)')
    row = '%-16s %8s %9s %8s  %s'
    lines = [title, row % ('STAGE', 'SECONDS', 'PREVIOUS', 'CHANGE', '')]
    slower = []
    for stage in current.get('stages', []):
        now = stage.get('seconds')
        then = before.get(stage['stage'], {}).get('seconds')
        change, notes = '', []
        if now is not None and then:
            percent = 100.0 * (now - then) / then
            change = '%+.0f%%' % percent
            if percent > threshold and now - then >= minimum:
                notes.append('SLOWER')
                slower.append(stage['stage'])
        if stage.get('status') != 'ok':
            notes.append(stage.get('status') or 'not run')
        if stage.get('attempts', 1) > 1:
            notes.append('%d attempts, %ds in all' % (stage['attempts'], stage['totalSeconds']))
        flaky = [entry['job'] for entry in current.get('retries', [])
                 if entry['stage'] == stage['stage'] and entry['result'] == 'passed']
        if flaky:
            notes.append('%d flake%s: %s' % (len(flaky), '' if len(flaky) == 1 else 's', ', '.join(flaky)))
        lines.append((row % (stage['stage'], '-' if now is None else now, '-' if then is None else then, change,
                             ', '.join(notes))).rstrip())
    lines.append((row % ('wall clock', current.get('wallSeconds', 0),
                         previous.get('wallSeconds', '-') if previous else '-', '', '')).rstrip())
    lines.extend(retry_lines(current, previous))
    return lines, slower


def retry_lines(current, previous):
    """FLAKY (passed only on retry), failed-again and REPEAT FLAKE lines under the stage table.
    A stages.json from before retries existed has no 'retries' key."""
    lines = []
    earlier = set((entry['stage'], entry['job']) for entry in (previous or {}).get('retries', [])
                  if entry.get('result') == 'passed')
    for entry in current.get('retries', []):
        what = '%s/%s %ss then %ss, first try %s' % (
            entry['stage'], entry['job'], entry.get('firstSeconds'), entry.get('retrySeconds'), entry.get('log'))
        if entry.get('detail'):
            what += ' (%s)' % entry['detail']
        if entry.get('result') == 'passed':
            lines.append('FLAKY (passed only on retry): ' + what)
            if (entry['stage'], entry['job']) in earlier:
                lines.append('REPEAT FLAKE: %s/%s also flaked in %s; fix the test' % (
                    entry['stage'], entry['job'], previous.get('version')))
        else:
            lines.append('Failed again on retry: ' + what)
    return lines


# ---------------------------------------------------------------- retries and ordering

def shard_unexplained(shard):
    """Why a failed shard's failed files do not account for its failure, or None when they do.
    Vitest's JSON report leaves out unhandled errors (it marks the file they came from as passed)
    and errors outside any test, so only the shard's log can tell; without a readable log
    summary the failure counts as unexplained."""
    try:
        text = pathlib.Path(shard['log']).read_text(errors='replace') if shard.get('log') else ''
    except OSError:
        text = ''
    text = re.sub(r'\x1b\[[0-9;]*m', '', text)
    if re.search(r'Unhandled (Error|Rejection)|^\s*Errors\s+\d+ errors?\b', text, re.M):
        return 'unhandled errors'
    counts = re.findall(r'^\s*Test Files\s+(\d+) failed\b', text, re.M)
    if not counts or int(counts[-1]) != len(shard.get('failedFiles', [])):
        return 'the log does not name the same failed files'
    return None


def shard_failures(summary, maximum):
    """[(file, seconds)] of a failed test-sharded.mjs run worth one retry, or [] when it is not:
    a shard that crashed, timed out, failed with no file named or failed for more than its
    failed files (an unhandled error, see shard_unexplained) leaves something a retry of those
    files would hide, and more than `maximum` failed files are a break, not a flake. Seconds
    come from the shard's vitest JSON report (0 when it has none)."""
    data = json.loads(pathlib.Path(summary).read_text())
    files = []
    for shard in data.get('shards', []):
        failed = shard.get('exitCode') != 0 or shard.get('timedOut')
        if shard.get('timedOut') or shard.get('signal') or (failed and not shard.get('failedFiles')):
            return []
        if failed and shard_unexplained(shard):
            return []
        times = {}
        report = shard.get('report')
        if report and pathlib.Path(report).is_file():
            try:
                for result in json.loads(pathlib.Path(report).read_text()).get('testResults', []):
                    times[result.get('name')] = (result.get('endTime', 0) - result.get('startTime', 0)) / 1000.0
            except ValueError:
                times = {}
        for name in shard.get('failedFiles', []):
            seconds = next((value for key, value in times.items() if key and key.endswith('/' + name)), 0)
            files.append((name, int(round(seconds))))
    if not files or len(files) > maximum:
        return []
    return files


def stage1_history(roots):
    """{job: seconds} from the newest JOB.secs directly in ROOT/<attempt>/ under any ROOT."""
    best = {}
    for root in roots:
        root = pathlib.Path(root)
        if not root.is_dir():
            continue
        for attempt in root.iterdir():
            if not attempt.is_dir():
                continue
            for secs in attempt.glob('*.secs'):
                try:
                    value, mtime = int(secs.read_text().strip()), secs.stat().st_mtime
                except (OSError, ValueError):
                    continue
                name = secs.name[:-len('.secs')]
                if name not in best or mtime > best[name][0]:
                    best[name] = (mtime, value)
    return dict((name, value) for name, (_mtime, value) in best.items())


def stage1_order(names, history, default=30):
    """Longest first by the last known time; a job with none counts as `default` seconds. Ties
    keep the given order."""
    return sorted(names, key=lambda name: -history.get(name, default))


def stage1_fleet_dirs(roots, limit=3):
    """The newest fleet result folders (ROOT/<attempt>/fleet with a summary.txt), newest first."""
    found = []
    for root in roots:
        root = pathlib.Path(root)
        if not root.is_dir():
            continue
        for summary in root.glob('*/fleet/summary.txt'):
            try:
                found.append((summary.stat().st_mtime, str(summary.parent)))
            except OSError:
                continue
    return [path for _mtime, path in sorted(found, reverse=True)[:limit]]


OBJECT_ID = re.compile(r'(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])')


def pinned_objects(root):
    """Every 40-hex object id written in the .mjs, .js and .json files under ROOT (not
    node_modules), sorted and unique: the commits and blobs the stage-1 audits read with git."""
    root = pathlib.Path(root)
    found = set()
    if root.is_dir():
        for path in root.rglob('*'):
            if 'node_modules' in path.parts or path.suffix not in ('.mjs', '.js', '.json') or not path.is_file():
                continue
            found.update(OBJECT_ID.findall(path.read_text(errors='replace')))
    return sorted(found)


# ---------------------------------------------------------------- command line

def main(argv=None):
    parser = argparse.ArgumentParser(prog='release_tools.py')
    commands = parser.add_subparsers(dest='command', required=True)
    command = commands.add_parser('packages')
    command.add_argument('root')
    command = commands.add_parser('sums')
    command.add_argument('--dir', required=True)
    command.add_argument('--out', required=True)
    command.add_argument('--append', action='store_true')
    command.add_argument('names', nargs='+')
    command = commands.add_parser('verify-sums')
    command.add_argument('--dir', required=True)
    command.add_argument('--digests')
    command.add_argument('names', nargs='+')
    command = commands.add_parser('google-env')
    command.add_argument('action', choices=('check', 'copy'))
    command.add_argument('paths', nargs='+')
    command = commands.add_parser('previous')
    command.add_argument('--version', required=True)
    command = commands.add_parser('newer')
    command.add_argument('first')
    command.add_argument('second')
    command = commands.add_parser('notes')
    command.add_argument('--public-context', action='store_true')
    command.add_argument('--refs', action='store_true')
    command.add_argument('--repo', required=True)
    command.add_argument('--to', required=True)
    command.add_argument('--version', required=True)
    command.add_argument('--out', required=True)
    command.add_argument('--base')
    command = commands.add_parser('public-notes')
    command.add_argument('--in', dest='source', required=True)
    command.add_argument('--out', required=True)
    command.add_argument('--rules')
    command = commands.add_parser('shard-failures')
    command.add_argument('--summary', required=True)
    command.add_argument('--max', type=int, default=5)
    command.add_argument('--names', action='store_true', help='file names only')
    command = commands.add_parser('stage1-order')
    command.add_argument('--history', action='append', default=[])
    command.add_argument('names', nargs='*')
    command = commands.add_parser('stage1-fleet-dirs')
    command.add_argument('--history', action='append', default=[])
    command = commands.add_parser('pinned-objects')
    command.add_argument('root')
    command = commands.add_parser('timing')
    command.add_argument('action', choices=('record', 'attempts', 'summary', 'compare', 'retry', 'retries'))
    command.add_argument('--file')
    command.add_argument('--out')
    command.add_argument('--stage')
    command.add_argument('--start', type=int)
    command.add_argument('--end', type=int)
    command.add_argument('--status')
    command.add_argument('--sha', default='')
    command.add_argument('--attempt', type=int, help='the attempt to record (1 when left out), or the only one retries lists')
    command.add_argument('--version')
    command.add_argument('--current')
    command.add_argument('--previous')
    command.add_argument('--threshold', type=float, default=25.0)
    command.add_argument('--min-seconds', type=int, default=10)
    command.add_argument('--retries')
    command.add_argument('--job')
    command.add_argument('--first', type=int, default=0)
    command.add_argument('--retry', type=int, default=0)
    command.add_argument('--result')
    command.add_argument('--log', default='')
    command.add_argument('--detail', default='')
    command = commands.add_parser('json-get')
    command.add_argument('file')
    command.add_argument('key')
    command = commands.add_parser('json-set')
    command.add_argument('file')
    command.add_argument('pairs', nargs='+')
    args = parser.parse_args(argv)
    # The fleet folders found under them go to run-tests.sh, which runs in another folder.
    if getattr(args, 'history', None):
        args.history = [os.path.abspath(path) for path in args.history]
    try:
        if args.command == 'packages':
            for directory, name in packages(args.root):
                print('%s\t%s' % (directory, name))
        elif args.command == 'sums':
            write_sums(args.dir, args.out, args.names, args.append)
        elif args.command == 'verify-sums':
            for note in verify_sums(args.dir, args.names, read_digests(args.digests) if args.digests else None):
                print('release_tools: ' + note)
        elif args.command == 'google-env':
            if args.action == 'check' and len(args.paths) == 1:
                google_check(args.paths[0])
            elif args.action == 'copy' and len(args.paths) == 2:
                google_copy(*args.paths)
                google_check(args.paths[1])
            else:
                parser.error('google-env check FILE | google-env copy SOURCE FILE')
        elif args.command == 'previous':
            wanted = version(args.version)
            if wanted is None:
                raise ToolError('Invalid version %s' % args.version)
            published = [version(item.get('tagName', '')[1:]) for item in json.load(sys.stdin)
                         if isinstance(item, dict) and not item.get('isDraft') and str(item.get('tagName', '')).startswith('v')]
            below = sorted(item for item in published if item is not None and item < wanted)
            if not below:
                raise ToolError('No published release below %s' % args.version)
            print('%d.%d.%d' % below[-1])
        elif args.command == 'newer':
            first, second = version(args.first), version(args.second)
            if first is None or second is None:
                raise ToolError('Invalid version')
            return 0 if first > second else 1
        elif args.command == 'notes':
            write_atomic(args.out, notes(args.repo, args.to, args.version, args.base, args.refs, args.public_context).encode(), 0o644)
        elif args.command == 'public-notes':
            write_atomic(args.out, public_notes(pathlib.Path(args.source).read_text(), args.rules).encode(), 0o644)
        elif args.command == 'timing':
            attempt = 1 if args.attempt is None else args.attempt
            if args.action == 'record':
                timing_record(args.file, args.stage, args.start, args.end, args.status, args.sha, attempt)
            elif args.action == 'attempts':
                print(timing_attempts(args.file, args.stage))
            elif args.action == 'retry':
                timing_retry(args.file, args.stage, args.job, args.first, args.retry, args.result, args.log,
                             args.detail, args.sha, attempt)
            elif args.action == 'retries':
                for entry in timing_retries(args.file, args.stage, args.sha or None, args.result, args.attempt):
                    print(entry['job'])
            elif args.action == 'summary':
                summary = timing_summary(args.file, args.version, args.retries)
                write_atomic(args.out, (json.dumps(summary, indent=2) + '\n').encode(), 0o644)
            else:
                current = json.loads(pathlib.Path(args.current).read_text())
                previous = json.loads(pathlib.Path(args.previous).read_text()) \
                    if args.previous and pathlib.Path(args.previous).is_file() else None
                lines, slower = timing_compare(current, previous, args.threshold, args.min_seconds)
                print('\n'.join(lines))
                if slower:
                    print('Slower than the previous release by more than %d%%: %s' % (args.threshold, ', '.join(slower)))
        elif args.command == 'shard-failures':
            for name, seconds in shard_failures(args.summary, args.max):
                print(name if args.names else '%s\t%d' % (name, seconds))
        elif args.command == 'stage1-order':
            for name in stage1_order(args.names, stage1_history(args.history)):
                print(name)
        elif args.command == 'stage1-fleet-dirs':
            for path in stage1_fleet_dirs(args.history):
                print(path)
        elif args.command == 'pinned-objects':
            for object_id in pinned_objects(args.root):
                print(object_id)
        elif args.command == 'json-get':
            value = json.loads(pathlib.Path(args.file).read_text()).get(args.key)
            if value is None:
                return 1
            print(value)
        elif args.command == 'json-set':
            path = pathlib.Path(args.file)
            data = json.loads(path.read_text()) if path.exists() else {}
            for pair in args.pairs:
                key, _, value = pair.partition('=')
                data[key] = value
            write_atomic(path, (json.dumps(data, indent=2, sort_keys=True) + '\n').encode(), 0o644)
    except (ToolError, OSError, ValueError, KeyError) as error:
        print('release_tools: %s' % error, file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
