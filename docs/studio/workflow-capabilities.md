# Workflow dependency checks

This page is for skill authors. Persi checks whether a skill can run on a machine before you start it: whether the tools, programs and operating system the skill asks for are there.

A skill supplies instructions. A provider session supplies tools. Persi keeps those separate, with capability evidence scoped to the execution machine, provider instance, exact folder and native session/thread.

In Settings > Skills, open a skill to see configuration, discovery, session registration and local check evidence. Settings shows one of three results: **Declared dependencies present**, **Cannot run here** or **Readiness unknown**. Every observation has a time and a reason. A discovered skill is not proof its instructions loaded. A registered tool is not proof the external account will authorize its next action.

Declare optional requirements in `SKILL.md` frontmatter:

```yaml
---
name: match-report
metadata:
  specwithcode:
    requires:
      tools:
        - mcp__reports__read_match
      binaries:
        - ffmpeg
      platforms:
        - darwin
        - linux
---
```

Only exact tool ids, executable names and platform names are accepted. Commands, binary paths, arguments, probe scripts, URLs, environment values and credentials are not accepted. A skill can list up to 64 tools and 32 programs. Platforms are `darwin`, `linux` and `win32`. Requirements contain no sign-in material and can travel with the project.

The skill picker checks dependencies on its own execution host. Proven blockers are left out of runnable skill choices; Settings explains them. Submission checks again at the actual provider session, including manually typed known skill invocations. Missing executables, unsupported platforms, malformed declarations and explicit native denials stop dispatch with a reason. Unknown or stale tool evidence is disclosed to the provider without granting access or assuming an absent tool. Skills without declarations retain their existing invocation behavior and show readiness unknown.

Binary checks inspect executable files on the execution PATH, never run commands. Native tool inspection reuses an already-open Codex thread's MCP inventory or Claude's native init metadata. Built-in or deferred tools may be omitted, so an absent tool in a partial list remains unknown. Providers without native session introspection report unsupported. Session closure and replacement discard their runtime evidence. Reopening a session does not inherit an old session's tool registration.

No external service calls are performed to prove workflow readiness. Even when every declared dependency is present, account authentication, OS permission and action authorization remain separate. No credential or provider home is copied between machines; no grant, install, enable, restart or remote provider turn is triggered by these checks. A disconnected or older remote server cannot be replaced with local capability evidence.

Agents can read the same evidence with `studio_workflow_capabilities {"skill":"match-report"}`. It is restricted to the calling project and returns each provider's own observations; an empty result does not prove the tool or workflow is unavailable elsewhere.

The existing app-managed project connections remain the explicit way to make a tool available across providers. Native provider plugins and ChatGPT account connectors keep their own loading and authorization rules. These checks do not emulate those connectors for other providers.

## How Settings > Skills handles files

The [skills guide](../user/skills.md) has the steps. These rules sit behind them.

- **Thread folders.** Persi links a project skill folder that a thread's own folder lacks into the same skill root. It writes only to a folder it made for a thread, never to a repository's main checkout, and never replaces a folder or a link that Git tracks. The links stay out of `git status` through a `.gitignore` inside the thread folder's skill root. The repository's shared exclude file is not changed.
- **Replacing a copy.** A replacement is bound to its preview. If the source or a destination changes in between, the preview is refused and must be made again. Replacing copies does not publish a version.
- **Editing.** Frontmatter that the editor does not support is reported, not dropped. Copies managed by a plugin or by the agent cannot be edited.
- **Installing on other machines.** An installation through the registry needs a verified content hash and permission to maintain machines. If the connection drops after a machine accepted it, the outcome stays unknown until that machine is read again. Finding the skill there is not an installation receipt.
- **Codex or Cursor without Claude Code.** The installer transforms Claude-specific frontmatter for these agents. The files can be written while the exact-content check fails, and Persi then does not report the skill as installed. Selecting Claude Code as well provides the original content.
- **Rendering.** **Instructions** renders Markdown links and inline code. It does not run embedded HTML or fetch remote images.
