import { parseComposerContextHref } from "@specweave-studio/shared/composerContextReferences";
import { filePreviewKind } from "@specweave-studio/shared/filePreview";
import { renderCodexFileCitationsAsMarkdown } from "@specweave-studio/client-runtime/codex-markdown-directives";

import {
  extractMarkdownLinkHrefs,
  fileReferenceSpans,
  mayBeDirectory,
  type MarkdownFileLinkMeta,
  resolveInlineCodeFileLinks,
  resolveMarkdownFileLinkMeta,
  threadFileFolders,
} from "./markdown-links";
import type { NativeArtifactReference } from "./nativeArtifacts";
import { SHEET_ARTIFACT_SUFFIX } from "@specweave-studio/shared/officeSheet";
import { isFormPath } from "@specweave-studio/shared/officeForm";
import { isUncPath, isWindowsAbsolutePath } from "@specweave-studio/shared/path";
import { isWhiteboardPath } from "@specweave-studio/shared/officeWhiteboard";

export type ThreadArtifactKind =
  | "image"
  | "video"
  | "audio"
  | "html"
  | "markdown"
  | "pdf"
  | "sheet"
  | "whiteboard"
  | "form"
  | "code"
  | "file"
  | "link"
  | "native";

interface ThreadArtifactBase {
  /** Stable across renders: the file's path, normalized, or the link's URL. */
  readonly key: string;
  readonly kind: ThreadArtifactKind;
  readonly name: string;
  /** The message that names it last. */
  readonly messageId: string;
}

export interface ThreadFileArtifact extends ThreadArtifactBase {
  readonly kind: Exclude<ThreadArtifactKind, "link" | "native">;
  /** How the message named it; the host settles where it is. */
  readonly meta: MarkdownFileLinkMeta;
  /** Other keys the same file was listed under, so something opened by one of them is found. */
  readonly aliases?: ReadonlyArray<string>;
}

export interface ThreadLinkArtifact extends ThreadArtifactBase {
  readonly kind: "link";
  readonly url: string;
  readonly host: string;
  /** True when the message gave the link a label; otherwise `name` is cut from the address. */
  readonly labelled?: boolean;
}

/** A page the thread published with `html_render`, kept as an attachment. */
export interface ThreadRenderArtifact extends ThreadArtifactBase {
  readonly kind: "html";
  readonly attachmentId: string;
}

/**
 * A page Claude Code published to claude.ai with its Artifact tool: a
 * reference to the account's private page, opened in the browser, never here.
 */
export interface ThreadNativeArtifact extends ThreadArtifactBase {
  readonly kind: "native";
  readonly native: NativeArtifactReference;
}

export type ThreadArtifact =
  | ThreadFileArtifact
  | ThreadLinkArtifact
  | ThreadRenderArtifact
  | ThreadNativeArtifact;

/** A file a thread's tool calls wrote, as the tool named it. */
export interface ThreadCreatedFile {
  readonly path: string;
  readonly itemId: string;
}

const WORKSPACE_DELIVERABLE_KINDS = new Set<ThreadArtifactKind>([
  "image",
  "video",
  "audio",
  "pdf",
  "html",
  "sheet",
  "whiteboard",
  "form",
]);

/** A file outside the workspace, or a picture, recording, PDF or page inside it. */
function isDeliverableFile(meta: MarkdownFileLinkMeta): boolean {
  if (meta.workspaceRelativePath === null) return true;
  return WORKSPACE_DELIVERABLE_KINDS.has(fileKind(meta.basename));
}

export interface ThreadArtifactMessage {
  readonly id: string;
  readonly text: string;
}

const FENCED_CODE_SEGMENT_PATTERN = /(```[\s\S]*?(?:```|$))/;
const INLINE_CODE_SPAN_PATTERN = /`([^`\n]+)`/g;
const TITLED_LINK_PATTERN = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;
const BARE_URL_PATTERN = /(?<![(<\w])https?:\/\/[^\s<>()`"']+[^\s<>()`"'.,;:!?]/g;

/** Text outside fenced code blocks: a path in an example is not an artifact. */
function proseSegments(text: string): string[] {
  return text.split(FENCED_CODE_SEGMENT_PATTERN).filter((_, index) => index % 2 === 0);
}

function fileKind(name: string): ThreadFileArtifact["kind"] {
  if (name.toLowerCase().endsWith(SHEET_ARTIFACT_SUFFIX)) return "sheet";
  if (isWhiteboardPath(name)) return "whiteboard";
  if (isFormPath(name)) return "form";
  const kind = filePreviewKind({ name });
  if (kind === "text") return "code";
  if (kind === "unsupported") return "file";
  return kind;
}

function linkArtifact(url: string, messageId: string, title?: string): ThreadLinkArtifact | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const path = parsed.pathname.replace(/\/+$/, "");
    const tail = path.split("/").filter(Boolean).slice(-2).join("/");
    const label = title?.trim() ?? "";
    return {
      key: url,
      kind: "link",
      url,
      host: parsed.hostname.replace(/^www\./, ""),
      name: label || (tail.length > 0 ? tail : parsed.hostname),
      labelled: label.length > 0,
      messageId,
    };
  } catch {
    return null;
  }
}

/** What one message or written file names, with what the answer was read for. */
interface NamedArtifacts {
  readonly cwd: string | undefined;
  readonly folders: string;
  readonly artifacts: ReadonlyArray<ThreadArtifact>;
}

const artifactsByMessage = new WeakMap<ThreadArtifactMessage, NamedArtifacts>();
const artifactsByFile = new WeakMap<ThreadCreatedFile, NamedArtifacts>();

/** The kept answer, or a new one. The same artifact objects come back until an input changes. */
function namedArtifacts<Source extends object>(
  known: WeakMap<Source, NamedArtifacts>,
  source: Source,
  cwd: string | undefined,
  folders: string,
  read: () => ReadonlyArray<ThreadArtifact>,
): ReadonlyArray<ThreadArtifact> {
  const kept = known.get(source);
  if (kept && kept.cwd === cwd && kept.folders === folders) return kept.artifacts;
  const artifacts = read();
  known.set(source, { cwd, folders, artifacts });
  return artifacts;
}

/** A whole segment that is a shell variable (`$RUN`, `${run}`); `$id.tsx` and `$100.png` are files. */
const SHELL_VARIABLE = /^\$(?:[A-Z_][A-Z0-9_]*|\{[^}]*\})$/;

/** `/tmp/<id>/x.png`, `/tmp/$RUN/x.png` and `/tmp/.../x.png` describe files; they name none. */
function isPlaceholderPath(path: string): boolean {
  return path
    .split(/[\\/]/)
    .some((segment) => /[<>]/.test(segment) || SHELL_VARIABLE.test(segment) || segment === "...");
}

/** Whether every place a reference may point is a placeholder. */
function namesPlaceholder(meta: MarkdownFileLinkMeta): boolean {
  return (meta.candidates ?? [meta.filePath]).every(isPlaceholderPath);
}

/** What one message names, in the order it names them, so the newest mention lists first. */
function messageArtifacts(
  message: ThreadArtifactMessage,
  cwd: string | undefined,
  contextFolders: ReadonlyArray<string>,
): ReadonlyArray<ThreadArtifact> {
  const found: Array<readonly [number, ThreadArtifact]> = [];
  const text = renderCodexFileCitationsAsMarkdown(message.text);
  const at = (needle: string) => Math.max(0, text.indexOf(needle));
  for (const href of extractMarkdownLinkHrefs(text)) {
    if (parseComposerContextHref(href) || /^https?:\/\//i.test(href)) continue;
    const meta = resolveMarkdownFileLinkMeta(href, cwd, cwd);
    if (meta && !mayBeDirectory(meta) && !namesPlaceholder(meta)) {
      found.push([at(`(${href}`), fileArtifact(meta, message.id)]);
    }
  }
  for (const [span, meta] of resolveInlineCodeFileLinks(
    fileReferenceSpans(message.text),
    cwd,
    cwd,
    contextFolders,
  )) {
    // Shorthand (`shot-{dark,light}.png`, `shot-*.png`) stays one entry with
    // the files it names: the host settles which exist, or that a file
    // really has the written name (`useSettledArtifacts`), as chat chips do.
    const files = meta.expansions?.filter(
      (file) => !mayBeDirectory(file) && !namesPlaceholder(file),
    );
    if (files ? files.length > 0 : !mayBeDirectory(meta) && !namesPlaceholder(meta)) {
      found.push([
        at(`\`${span}`),
        fileArtifact(files ? { ...meta, expansions: files } : meta, message.id),
      ]);
    }
  }
  for (const match of text.matchAll(TITLED_LINK_PATTERN)) {
    const link = linkArtifact(match[2]!, message.id, match[1]);
    if (link) found.push([match.index, link]);
  }
  const prose = proseSegments(text).join("\n").replace(INLINE_CODE_SPAN_PATTERN, "");
  for (const match of prose.matchAll(BARE_URL_PATTERN)) {
    const link = linkArtifact(match[0], message.id);
    if (link) found.push([at(match[0]), link]);
  }
  return found.toSorted((left, right) => left[0] - right[0]).map(([, artifact]) => artifact);
}

/**
 * Every file, page, document and link a thread's messages name, newest first,
 * each once. Folders are left out: they are places, not things the thread made.
 * Paths are as the messages wrote them; `useExistingFileLinks` settles them.
 *
 * It runs for every event of a running thread, so each message is read once:
 * pass the messages as the thread state holds them, which keeps their objects.
 */
export function collectThreadArtifacts(
  messages: ReadonlyArray<ThreadArtifactMessage>,
  cwd: string | undefined,
  createdFiles: ReadonlyArray<ThreadCreatedFile> = [],
): ThreadArtifact[] {
  const byKey = new Map<string, ThreadArtifact>();
  const add = (artifact: ThreadArtifact) => {
    byKey.delete(artifact.key);
    byKey.set(artifact.key, artifact);
  };
  // Files the thread wrote outside its workspace (a store listing in
  // ~/Downloads) are deliverables even when no reply names them; edits inside
  // the workspace are the diff's business.
  for (const file of createdFiles) {
    namedArtifacts(artifactsByFile, file, cwd, "", () => {
      const meta = resolveMarkdownFileLinkMeta(file.path, cwd, cwd);
      return meta && !mayBeDirectory(meta) && isDeliverableFile(meta)
        ? [fileArtifact(meta, file.itemId)]
        : [];
    }).forEach(add);
  }
  const contextFolders = threadFileFolders(messages, cwd);
  const folders = contextFolders.join("\n");
  for (const message of messages) {
    namedArtifacts(artifactsByMessage, message, cwd, folders, () =>
      messageArtifacts(message, cwd, contextFolders),
    ).forEach(add);
  }
  return [...byKey.values()].reverse();
}

/**
 * The artifacts as the host settled them (newest first): shorthand becomes the
 * files the host has, a file it lacks drops out, and a file named in several
 * ways (on its own, in shorthand, by a relative name) lists once, where it is
 * newest.
 */
export function settleThreadArtifacts(
  authored: ReadonlyArray<ThreadArtifact>,
  settled: ReadonlyMap<string, MarkdownFileLinkMeta>,
): ThreadArtifact[] {
  // A file named in several ways lists once, where it is newest, under the key of its oldest
  // mention: that key was in the list first, so a viewer open on it stays open when a newer
  // message names the file another way or the host settles a path. Only the comparison uses
  // where the host found the file.
  const entries = authored.flatMap((artifact): Array<readonly [string, ThreadArtifact]> => {
    if (!("meta" in artifact)) return [[artifact.key, artifact]];
    const meta = settled.get(artifact.key) ?? artifact.meta;
    if (meta.glob || meta.expansions) {
      // Newest first, like the rest, so stepping through reads in written order.
      return (meta.expansions ?? [])
        .filter((file) => !file.unresolved && !file.requiresHost)
        .map((file) => fileArtifact(file, artifact.messageId))
        .map((file) => [file.key, file] as const)
        .toReversed();
    }
    // A file the host does not have, or a bare name it has not confirmed
    // yet, is not something to open.
    if (meta.unresolved || meta.requiresHost) return [];
    // The first guess may sit beside a placeholder; wait for the host's answer.
    if (meta.candidates && isPlaceholderPath(meta.filePath)) return [];
    const found = fileArtifact(meta, artifact.messageId);
    return [[found.key, { ...found, key: artifact.key }]];
  });
  const oldestKey = new Map(entries.map(([foundKey, artifact]) => [foundKey, artifact.key]));
  const names = new Map<string, Set<string>>();
  for (const [foundKey, artifact] of entries) {
    names.set(foundKey, (names.get(foundKey) ?? new Set([foundKey])).add(artifact.key));
  }
  const seen = new Set<string>();
  return entries.flatMap(([foundKey, artifact]): ThreadArtifact[] => {
    const key = oldestKey.get(foundKey) ?? artifact.key;
    if (seen.has(foundKey) || seen.has(key)) return [];
    seen.add(foundKey).add(key);
    if (!("meta" in artifact)) return [artifact];
    // The older name may settle after a newer one was opened, so every name stays findable.
    const aliases = [...(names.get(foundKey) ?? [])].filter((name) => name !== key);
    return [aliases.length > 0 ? { ...artifact, key, aliases } : { ...artifact, key }];
  });
}

/** Where the entry opened under `key` is now: by its key, else by another name of the same file. */
export function findArtifactIndex(
  artifacts: ReadonlyArray<{ readonly key: string; readonly aliases?: ReadonlyArray<string> }>,
  key: string,
): number {
  const exact = artifacts.findIndex((artifact) => artifact.key === key);
  return exact >= 0
    ? exact
    : artifacts.findIndex((artifact) => artifact.aliases?.includes(key) === true);
}

/**
 * One spelling per path: `/tmp/e//x.png`, `/tmp/e/./x.png` and
 * `/tmp/e/../e/x.png` are `/tmp/e/x.png`. Text only: symlinks and letter case
 * are the host's to settle.
 */
function normalizedPath(path: string): string {
  const windows = isWindowsAbsolutePath(path);
  const separator = windows ? "\\" : "/";
  const written = windows ? path.replaceAll("/", "\\") : path;
  const unc = isUncPath(written);
  const root = unc ? "\\\\" : written.startsWith("/") ? "/" : "";
  // `..` never climbs above the root, the drive, the share or the home folder.
  const floor = unc ? 2 : windows || written.startsWith("~/") ? 1 : 0;
  const segments: string[] = [];
  for (const segment of written.slice(root.length).split(separator)) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") segments.push(segment);
    else if (segments.length > floor && segments.at(-1) !== "..") segments.pop();
    else if (root === "" && !windows) segments.push(segment);
  }
  return `${root}${segments.join(separator)}`;
}

export function fileArtifact(meta: MarkdownFileLinkMeta, messageId: string): ThreadFileArtifact {
  const { line: _line, column: _column, endLine: _endLine, label: _label, ...file } = meta;
  return {
    // One entry per file: `app.ts:12` and `app.ts:40` are the same artifact.
    key: `file:${normalizedPath(meta.filePath.replace(/(?::\d+){1,2}$/, ""))}`,
    kind: fileKind(meta.basename),
    name: meta.basename,
    meta: file,
    messageId,
  };
}

/** One value per file, however an entry's own key was written (a relative name, a full path). */
export function artifactFileKey(artifact: ThreadArtifact): string {
  return "meta" in artifact ? fileArtifact(artifact.meta, artifact.messageId).key : artifact.key;
}

export function nativeArtifact(native: NativeArtifactReference): ThreadNativeArtifact {
  return {
    key: `native:${native.key}`,
    kind: "native",
    name: native.title,
    native,
    messageId: native.itemId,
  };
}

/**
 * Artifacts the viewer shows: everything but links and native artifacts,
 * which open in the browser. A claude.ai page is never framed here.
 */
export function isViewableArtifact(
  artifact: ThreadArtifact,
): artifact is ThreadFileArtifact | ThreadRenderArtifact {
  return artifact.kind !== "link" && artifact.kind !== "native";
}
