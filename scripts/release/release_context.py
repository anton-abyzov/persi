"""Optional public release metadata. Never publish arbitrary PR descriptions or spec prose."""
import json
import re
import subprocess

APP = 'anton-abyzov/persi'
UMBRELLA = 'anton-abyzov/specweave-umb'

# Reviewed copy for merges without release trailers. Key by immutable merge,
# never by title or PR number alone. New work can use the PR template below.
COPY = {
    '12c74b5be37f6c8aab3fb855ed213610cb15619b': ('2072', 'highlight',
        'Move threads between Chats and a project',
        'Move a chat into a project, keep it listed in both places, or move it back to Chats. '
        'Moving it back preserves the conversation, working folder and helpers.'),
    '52ab15809e019e46e72e50ac390c73da541ade92': ('2068', '',
        'Copy a thread after its worktree is removed',
        'Persi can now find the saved checkpoint in a nested repository. The handoff dialog also '
        'distinguishes an unreachable machine from a reply it could not read.'),
    'b9becb3be139c5082da384d69f39540148998f9b': ('2067', 'guide',
        'Follow four guides with screenshots',
        'See how to compare models, move a chat to another machine, import projects and set up Persi Jarvis.'),
    'f573005bc5a42f5cd8a19807808f3746f9da2652': ('2067', 'highlight',
        'Guide update: when you can move a thread',
        'A working chat can join a project and keep running unless the move starts a new thread. '
        'To move back to Chats, wait for the thread and its helpers to finish. The project folder '
        'only needs to be available if one of them works there.'),
    '7afa1796cf2a56f71e02f1cce4372fb9344a4f15': ('2067', '',
        'Check routines before moving a thread',
        'If a routine posts '
        'to a helper and the move keeps the same thread, pause or redirect the routine first. Both moves require an online machine.'),
    '493efd6e5bc89f1cfdbcdbcec4612d15b6ee936d': ('2074', 'highlight',
        'See what’s happening before a remote screen appears',
        'The viewer distinguishes connecting, waiting for a picture and connection errors. When a '
        'session ends, you can reopen it or close the viewer from one place.'),
    'a788aa25ed705332e502664a264048e4a57fa7d4': ('2074', '',
        'Recognize a locked machine',
        'A distinct icon separates a locked screen from an ended session without relying on color alone.'),
    '22f1d85924a2c48215c693a2acefc14d50e9eb78': ('2042', 'maintenance',
        'Balance web and server tests',
        'Checks now split the server suite into 24 groups and the web suite into 8 using measured run times.'),
    'c43cde5f719fd50b93ab7c3ffdedddce43cc20a7': ('2042', 'maintenance',
        'Run fleet checks in parallel', 'Three macOS runners share the fleet tests.'),
    '10e7bd6711eb2845bfb4d0b3fe9f063d9e8e2898': ('2042', 'maintenance',
        'Catch incomplete test runs', 'The release checks reject missing or duplicate server test groups.'),
}


def query(body):
    result = subprocess.run(['gh', 'api', '--hostname', 'github.com', 'graphql', '-f', 'query=query{' + body + '}'],
                            capture_output=True, timeout=10, check=False)
    # GitHub returns partial data and gh exits nonzero for a missing PR alias.
    data = json.loads(result.stdout).get('data')
    if not isinstance(data, dict):
        raise ValueError('No GitHub metadata')
    return data


def public_data(commits):
    """Two bounded requests. Confirm the PR belongs to this merge before using its metadata."""
    pulls = {}
    for sha, subject in commits:
        number = re.search(r'\(#([1-9][0-9]{0,8})\)$', subject)
        if number and len(pulls) < 60:
            pulls[sha] = number[1]
    fields = ' '.join('p%s:pullRequest(number:%s){mergeCommit{oid} headRefName body files(first:100){pageInfo{hasNextPage} nodes{path}}}'
                      % (number, number) for number in sorted(set(pulls.values())))
    data = query('app:repository(owner:"anton-abyzov",name:"persi"){isPrivate ' + fields + '} '
                 'umb:repository(owner:"anton-abyzov",name:"specweave-umb"){isPrivate ref(qualifiedName:"refs/heads/main"){target{oid}}}')
    if data['app']['isPrivate'] is not False:
        return {}, {}
    verified = {}
    for sha, number in pulls.items():
        pr = data['app'].get('p' + number) or {}
        if (pr.get('mergeCommit') or {}).get('oid') == sha:
            verified[sha] = (number, pr)
    if not data.get('umb') or data['umb']['isPrivate'] is not False:
        return verified, {}
    revision = ((data['umb'].get('ref') or {}).get('target') or {}).get('oid') or ''
    if not re.fullmatch('[0-9a-f]{40}', revision):
        return verified, {}
    try:
        tree = query('repository(owner:"anton-abyzov",name:"specweave-umb"){object(expression:"'
                     + revision + ':.specweave/increments"){... on Tree{entries{name type}}}}')
        folders = tree['repository']['object']['entries']
        links = {}
        for entry in folders:
            match = re.fullmatch(r'(\d{4,})-[a-zA-Z0-9_.-]+', entry['name'])
            if match and entry['type'] == 'tree':
                number = match[1]
                links[number] = None if number in links else (
                    f'https://github.com/{UMBRELLA}/tree/{revision}/.specweave/increments/{entry["name"]}')
        return verified, links
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError, AttributeError):
        return verified, {}


def safe_copy(text):
    return (0 < len(text) <= 400 and not re.search(
        r'[@#<`\[\]*|_\\]|://|(?<![a-z0-9])/(?! )|[a-z]\.[a-z]{2,}|'
        r'(?:token|secret|password)\s*[:=]|[\x00-\x1f]', text, re.I))


def context(sha, pr):
    if sha in COPY:
        return COPY[sha]
    body = pr.get('body') or ''
    explicit = re.search(r'(?im)^(?:part of )?increment[: ]+([0-9]{4,})\b', body)
    branch = re.search(r'(?:^|/)(\d{4,})-(?=[A-Za-z])', pr.get('headRefName') or '')
    increment = (explicit or branch)[1] if explicit or branch else None
    # Only an opt-in paragraph is public copy. Ignore links, code, mentions and markup.
    match = re.search(r'(?im)^## Release note[ \t]*\n+([^\n]+(?:\n(?![#*-])[^\n]+)*)', body.replace('\r\n', '\n'))
    detail = ' '.join(match[1].split()) if match else ''
    if not safe_copy(detail):
        detail = ''
    files = pr.get('files') or {}
    # A partial alphabetical sample cannot establish the scope of a change.
    paths = [] if (files.get('pageInfo') or {}).get('hasNextPage') else [
        item['path'] for item in (files.get('nodes') or []) if item and not re.search(r'\.(test|spec)\.', item['path'])]
    guides = [p[10:-3].replace('-', ' ') for p in paths if re.fullmatch(r'docs/user/[a-z-]+\.md', p)]
    guide_only = any(p.startswith('docs/user/') for p in paths) and all(p.startswith('docs/') for p in paths)
    if not detail and guides:
        detail = 'Updated guides: ' + ', '.join(guides[:3]) + (' and more.' if len(guides) > 3 else '.')
    if not detail:
        areas = {'web': 'web app', 'desktop': 'desktop app', 'mobile': 'mobile app',
                 'server': 'server', 'chrome-extension': 'Chrome extension'}
        touched = [name for key, name in areas.items() if any(p.startswith('apps/' + key + '/') for p in paths)]
        if touched:
            detail = 'Affected areas: ' + ', '.join(touched) + '.'
    return increment, 'guide' if guide_only else '', '', detail
