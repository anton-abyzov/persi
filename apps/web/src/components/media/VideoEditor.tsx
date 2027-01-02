import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Play,
  Pause,
  Plus,
  Layers,
  Copy,
  Download,
  Scissors,
} from "lucide-react";
import { randomUUID } from "~/lib/utils";
import { requestConfirmDialog } from "../../confirmDialog";
import { toastManager } from "../ui/toast";
import { resumeVideoEdit } from "./protectVideoSession";
import type { ExpandedImageItem } from "../chat/ExpandedImagePreview";
import { connectAudio, dissolve, follow, recordCut, timecode } from "./videoCut";
import {
  canKeepVideoEdits,
  isVideoEditOpen,
  openVideoEdit,
  portableVideoItem,
  registerVideoEditor,
  sameVideo,
  type SavedCut,
  savedVideoEdits,
  type SavedNote,
  unsavedVideoEdit,
  type VideoEdit,
  type VideoEditContent,
  type VideoEditHandle,
  videoEditSources,
  type VideoEditState,
} from "./videoEdits";
import "./videoEditor.css";

/** The cut every edit starts from. One name for it lets two edits of a video join. */
const SOURCE = "source";

type Clip = {
  id: string;
  /** Its stored copy. */
  file: string | null;
  src: string;
  name: string;
  duration: number;
  size: string;
  prompt: string;
  notes: ReadonlyArray<SavedNote>;
  failed: boolean;
  playbackOnly?: boolean;
};
function clip(src: string, name: string, id: string, file: string | null): Clip {
  return { id, file, src, name, duration: 0, size: "", prompt: "", notes: [], failed: false };
}
const toSaved = ({ id, name, file, duration, size, prompt, notes }: Clip): SavedCut => ({
  id,
  name,
  file,
  duration,
  size,
  prompt,
  notes,
});
/** A stored video is measured again as it loads; one that is missing keeps what was known. */
function fromSaved(cut: SavedCut, urls: ReadonlyMap<string, string>): Clip {
  const src = cut.file ? urls.get(cut.file) : undefined;
  return {
    ...cut,
    src: src ?? "",
    duration: src ? 0 : cut.duration,
    size: src ? "" : cut.size,
    failed: !src && cut.id !== SOURCE,
  };
}

const SAVE_STATE: Record<VideoEditState | "copying" | "linked", string> = {
  empty: "",
  saving: "Saving…",
  saved: "Saved on this device",
  partial: "Notes saved. A video did not fit on this device.",
  missing: "Notes saved. A video is missing on this device.",
  copying: "Notes saved. Copying the video…",
  linked: "Notes saved. The video itself is not copied.",
  failed: "Not saved on this device",
};

function meter(analyser: AnalyserNode, bar: HTMLMeterElement) {
  const samples = new Float32Array(analyser.fftSize);
  let frame = 0;
  const tick = () => {
    analyser.getFloatTimeDomainData(samples);
    let peak = 0;
    for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
    bar.value = peak;
    frame = requestAnimationFrame(tick);
  };
  tick();
  return () => {
    cancelAnimationFrame(frame);

    bar.value = 0;
  };
}

interface OpenEdit {
  readonly handle: VideoEditHandle;
  /** Object URLs for the stored files. */
  readonly urls: ReadonlyMap<string, string>;
}

/**
 * The editor over its saved edit. Closing it, leaving the page or losing the
 * thread keeps the edit, and opening the same video again continues it.
 */
export default function VideoEditor(props: {
  src: string | null;
  name: string;
  item?: ExpandedImageItem;
  savedEdit?: VideoEdit | undefined;
}) {
  const { src, name, savedEdit } = props;
  const item = props.item ?? { src, name, type: "video" as const };
  // As text, so the same video named by a new object is still the same.
  const sources = JSON.stringify(savedEdit?.sources ?? videoEditSources(item));
  const unsentKey = props.item?.unsentKey;
  const [opened, setOpened] = useState<OpenEdit | null>(() =>
    canKeepVideoEdits() ? null : { handle: unsavedVideoEdit(), urls: new Map() },
  );
  const [generation, setGeneration] = useState(0);
  const editor = useRef<ReturnType<typeof registerVideoEditor> | null>(null);
  const quiet = useRef(false);
  useEffect(() => {
    if (!canKeepVideoEdits()) return;
    let gone = false;
    let edit: OpenEdit | null = null;
    quiet.current = false;
    void openVideoEdit(JSON.parse(sources) as string[], unsentKey).then((handle) => {
      if (gone) {
        void handle.close();
        return;
      }
      const urls = new Map([...handle.files].map(([id, file]) => [id, URL.createObjectURL(file)]));
      edit = { handle, urls };
      setOpened(edit);
    });
    return () => {
      gone = true;
      setOpened(null);
      if (!edit) return;
      const { handle, urls } = edit;
      urls.forEach((url) => URL.revokeObjectURL(url));
      const { left = false, abandoned = false } = editor.current ?? {};
      const wasQuiet = quiet.current;
      // A large video can take a while to copy, and the edit is not whole before that.
      let copying: ReturnType<typeof toastManager.add> | undefined;
      const slow = setTimeout(() => {
        copying = toastManager.add({
          type: "loading",
          title: "Saving the video edit…",
          description: name,
          timeout: 0,
        });
      }, 1000);
      void handle.close(left || wasQuiet).then((kept) => {
        clearTimeout(slow);
        if (copying) toastManager.close(copying);
        if (wasQuiet || (kept && isVideoEditOpen(kept))) return;
        if (kept) {
          const whole = handle.state() === "saved" && kept.cuts.every((cut) => cut.file);
          const notice = toastManager.add({
            type: whole ? "success" : "warning",
            title: whole ? "Video edit saved" : "Video edit saved without one of its videos",
            description: name,
            // One that was taken away, as when its thread is deleted, waits to be noticed.
            ...(left ? {} : { timeout: 0 }),
            actionProps: {
              children: "Resume",
              onClick: () => resumeVideoEdit(kept, () => toastManager.close(notice)),
            },
          });
        } else if (handle.state() === "failed" && !abandoned)
          toastManager.add({
            type: "error",
            title: "Could not save the video edit",
            description: name,
          });
      });
    };
  }, [sources, unsentKey, generation, name]);
  if (!opened) return "Opening editor…";
  return (
    <VideoEditorSession
      src={src}
      name={name}
      item={item}
      opened={opened}
      onRegister={(registered) => (editor.current = registered)}
      onReload={() => {
        quiet.current = true;
        setGeneration((value) => value + 1);
      }}
    />
  );
}

function VideoEditorSession({
  src: linked,
  name,
  item,
  opened: { handle, urls: savedUrls },
  onRegister,
  onReload,
}: {
  src: string | null;
  name: string;
  item: ExpandedImageItem;
  opened: OpenEdit;
  onRegister: (editor: ReturnType<typeof registerVideoEditor>) => void;
  onReload: () => void;
}) {
  const restored = handle.restored;
  const [cuts, setCuts] = useState(() => {
    const list = restored?.cuts.map((cut) => fromSaved(cut, savedUrls)) ?? [
      clip("", name, SOURCE, null),
    ];
    // A copy that is not on disk after all is made again.
    return list.map((cut, i) =>
      i
        ? cut
        : {
            ...cut,
            file: cut.file && savedUrls.has(cut.file) ? cut.file : null,
            ...(linked ? { src: linked, duration: 0 } : {}),
          },
    );
  });
  // The original when it can be read, else the copy kept with the edit.
  const [copySrc, setCopySrc] = useState<string | null>(null);
  const src = copySrc ?? linked ?? savedUrls.get(restored?.cuts[0]?.file ?? "") ?? null;
  const [selected, select] = useState(() =>
    Math.max(0, restored?.cuts.findIndex((cut) => cut.id === restored.selected) ?? 0),
  );
  const files = useRef(new Map(handle.files));
  const [compare, setCompare] = useState(true);
  const stage = useRef<HTMLDivElement>(null);
  useEffect(() => {
    stage.current?.children[selected]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selected, compare]);
  const [time, setTime] = useState(restored?.time ?? 0);
  const [fps, setFps] = useState(30);
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>(restored?.drafts ?? {});
  const cut = cuts[selected]!;
  const note = drafts[cut.id] ?? "";
  const setNote = (value: string) => setDrafts((old) => ({ ...old, [cut.id]: value }));
  const [insert, setInsert] = useState<{ clip: Clip; at: number; owner: number } | null>(() => {
    const saved = restored?.insert;
    const owner = restored?.cuts.findIndex((item) => item.id === saved?.owner) ?? -1;
    return saved && owner >= 0
      ? { clip: fromSaved(saved.cut, savedUrls), at: saved.at, owner }
      : null;
  });
  const [playing, setPlaying] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [output, setOutput] = useState(() => ({
    file: restored?.output ?? null,
    src: savedUrls.get(restored?.output ?? "") ?? "",
  }));
  const [status, setStatus] = useState(restored ? "Continuing your saved edit" : "");
  const initialBrief =
    "Use " +
    name +
    ". Edit the same intro independently with Astra, Claude and Gemini. Use the same footage and prior approved edits. Save three separate cuts and keep the originals.";
  const [brief, setBrief] = useState(restored?.brief || initialBrief);
  const graphs = useRef(new Map<HTMLVideoElement, ReturnType<typeof connectAudio>>());
  const active = useRef(false);
  const urls = useRef(new Set<string>());
  const videos = useRef(new Map<number, HTMLVideoElement>());
  const preview = useRef<HTMLVideoElement>(null);
  const overlay = useRef<HTMLVideoElement>(null);
  const level = useRef<HTMLMeterElement>(null);
  const run = useRef<{ cancel: (byUser?: boolean) => void } | null>(null);
  // Keep active playback pinned while a signed capability is refreshed.
  useEffect(() => {
    if (!src) {
      if (selected === 0) run.current?.cancel();
      return;
    }
    if (playing || exporting) return;
    setCuts((list) =>
      list[0]?.src === src
        ? list
        : list.map((item, i) =>
            i === 0
              ? {
                  ...item,
                  src,
                  duration: item.src ? item.duration : 0,
                  failed: false,
                  playbackOnly: false,
                }
              : item,
          ),
    );
  }, [src, playing, exporting, selected]);
  const section = useRef<HTMLElement>(null);
  const isExporting = useRef(false);
  isExporting.current = exporting;
  useEffect(() => {
    onRegister(registerVideoEditor(section.current!, handle, () => isExporting.current));
    // The registration belongs to this section for as long as it is mounted.
  }, [handle]);
  const [saveState, setSaveState] = useState(handle.state);
  useEffect(() => {
    setSaveState(handle.state());
    return handle.watch(setSaveState);
  }, [handle]);
  const changed =
    cuts.length > 1 ||
    insert !== null ||
    output.file !== null ||
    cuts.some((item) => item.notes.length > 0 || item.prompt !== "") ||
    Object.values(drafts).some((text) => text !== "") ||
    brief !== initialBrief;
  const content: VideoEditContent | null = changed
    ? {
        item: portableVideoItem(item),
        brief: brief === initialBrief ? "" : brief,
        cuts: cuts.map(toSaved),
        drafts,
        insert: insert && {
          cut: toSaved(insert.clip),
          at: insert.at,
          owner: cuts[insert.owner]!.id,
        },
        output: output.file,
        selected: cut.id,
        time,
      }
    : null;
  const latest = useRef(content);
  latest.current = content;
  // The playhead alone does not write: it moves with every frame.
  useEffect(() => {
    handle.save(latest.current, new Map(files.current));
  }, [handle, changed, brief, cuts, drafts, insert, output, selected]);
  // Keep a copy of the source with the edit, so both survive its thread.
  const needsCopy = changed && Boolean(linked) && !cuts[0]!.file;
  const [failedCopy, setFailedCopy] = useState<string | null>(null);
  const copyFailed = failedCopy === linked;
  useEffect(() => {
    if (!needsCopy || !linked || copyFailed || !canKeepVideoEdits()) return;
    let gone = false;
    void handle.copySource(linked).then(({ url, copy }) => {
      if (gone) return;
      // The address can have been signed again since; the new one gets its own try.
      if (!copy) return setFailedCopy(url);
      files.current.set(copy.file, copy.blob);
      setCuts((list) => list.map((item, i) => (i ? item : { ...item, file: copy.file })));
    });
    return () => {
      gone = true;
    };
  }, [handle, needsCopy, linked, copyFailed]);
  const [others, setOthers] = useState<ReadonlyArray<VideoEdit>>([]);
  const listOthers = useCallback(
    () =>
      void savedVideoEdits().then((edits) =>
        setOthers(edits.filter((edit) => !sameVideo(edit.sources, handle.sources))),
      ),
    [handle],
  );
  const saving =
    saveState !== "saved" || cuts[0]!.file
      ? saveState
      : linked && !copyFailed
        ? "copying"
        : "linked";
  const layer = insert?.owner === selected ? insert : null;
  const start = layer?.at ?? 0;
  const end = Math.min(cut.duration, start + (layer?.clip.duration ?? 0));
  const ready =
    (selected !== 0 || Boolean(src)) &&
    cut.duration > 0 &&
    !cut.failed &&
    (!layer || (end > start && !layer.clip.failed));

  useEffect(() => {
    active.current = true;
    const audio = graphs.current;
    const owned = urls.current;
    const hide = () => {
      if (document.hidden) {
        run.current?.cancel();
        preview.current?.pause();
      }
    };
    document.addEventListener("visibilitychange", hide);
    return () => {
      active.current = false;
      document.removeEventListener("visibilitychange", hide);
      run.current?.cancel();
      audio.forEach((graph) => void graph.context.close());
      audio.clear();
      owned.forEach((url) => URL.revokeObjectURL(url));
    };
  }, []);
  function store(blob: Blob) {
    const file = randomUUID();
    files.current.set(file, blob);
    return { file, src: own(blob) };
  }
  function own(blob: Blob) {
    const url = URL.createObjectURL(blob);
    urls.current.add(url);
    return url;
  }
  function patch(index: number, changes: Partial<Clip>) {
    setCuts((list) => list.map((item, i) => (i === index ? { ...item, ...changes } : item)));
  }
  function seek(value: number, index = selected) {
    run.current?.cancel();
    const position = Math.max(0, Math.min(value, cuts[index]!.duration));
    setTime(position);
    for (const v of videos.current.values())
      if (Number.isFinite(v.duration)) v.currentTime = Math.min(position, v.duration);
    const over = overlay.current;
    if (over && insert && Number.isFinite(over.duration))
      over.currentTime = Math.min(over.duration, Math.max(0, position - insert.at));
  }
  function choose(index: number) {
    seek(time, index);
    select(index);
    setStatus("");
  }
  function play(render = false) {
    const base = videos.current.get(selected);
    if (!base || !ready || run.current || (render && cut.playbackOnly)) return;
    preview.current?.pause();
    if (render || base.ended || time >= cut.duration) seek(0);
    const over = layer ? overlay.current : null;
    let recorder: ReturnType<typeof recordCut> | undefined;
    let stopMeter: (() => void) | undefined;
    let frame = 0;
    let drainingFrom: number | null = null;
    let stopped = false;
    let cancelled = false;
    const stop = (success = false) => {
      if (stopped) return;
      stopped = true;
      cancelAnimationFrame(frame);
      stopMeter?.();
      videos.current.forEach((v) => v.pause());
      over?.pause();
      setPlaying(false);
      setTime(base.currentTime);
      recorder?.stop(success);
      if (!recorder) {
        setExporting(false);
        if (render)
          setStatus(
            cancelled
              ? "Export cancelled"
              : "Export interrupted. Keep this tab visible and the source connected.",
          );
      }
      run.current = null;
    };
    run.current = {
      cancel: (byUser = false) => {
        cancelled = byUser;
        stop();
      },
    };
    setPlaying(true);
    setExporting(render);
    setStatus(render ? "Exporting in real time · keep this view open" : "");
    const sync = (v: HTMLVideoElement, position: number) =>
      follow(v, position, () => {
        if (stopped) return;
        stop();
        setStatus("Could not start synchronized playback.");
      });
    const tick = () => {
      if (stopped) return;
      const t = base.currentTime;
      setTime(t);
      if (compare && !render)
        videos.current.forEach((v, i) => {
          if (i !== selected) sync(v, t);
        });
      if (over) {
        if (t >= start && t < end) sync(over, t - start);
        else over.pause();
      }
      if (
        recorder &&
        over &&
        t >= start &&
        t < end &&
        (over.readyState < 2 || Math.abs(over.currentTime - (t - start)) > 0.15)
      ) {
        stop();
        return;
      }
      if (base.ended && recorder) {
        // Deliver the buffered tail as well, unless the user cancels.
        drainingFrom ??= performance.now();
        const elapsed = (performance.now() - drainingFrom) / 1000;
        recorder.paint(base.duration + elapsed);
        if (elapsed < 3 / 30) {
          frame = requestAnimationFrame(tick);
          return;
        }
      } else recorder?.paint();
      if (base.ended) {
        stop(true);
        return;
      }
      frame = requestAnimationFrame(tick);
    };
    const begin = async () => {
      if (stopped) return;
      try {
        if (cut.playbackOnly) {
          await base.play();
          tick();
          return;
        }
        let graph = graphs.current.get(base);
        if (!graph) {
          graph = connectAudio(base);
          graphs.current.set(base, graph);
        }
        await graph.context.resume();
        if (stopped) return;
        if (render) {
          recorder = recordCut(base, graph.destination.stream, over, start, end, (file) => {
            if (!active.current) return;
            setExporting(false);
            if (!file) {
              stop();
              setStatus(
                cancelled
                  ? "Export cancelled"
                  : "Export interrupted. Keep this tab visible and the source connected.",
              );
              return;
            }
            const next = store(file);
            if (output.src) {
              URL.revokeObjectURL(output.src);
              urls.current.delete(output.src);
            }
            setOutput(next);
            setStatus("Export ready · preview below");
          });
        }
        try {
          if (!render && level.current) stopMeter = meter(graph.analyser, level.current);
        } catch {
          /* optional meter */
        }
        void base
          .play()
          .then(tick)
          .catch(() => {
            if (stopped) return;
            stop();
            setStatus("Playback unavailable. Try a local cut.");
          });
      } catch {
        if (stopped) return;
        stop();
        setStatus(
          render
            ? "Export unavailable. Use a local file in Chromium."
            : "Playback unavailable. Try a local cut.",
        );
      }
    };
    if (base.seeking) base.addEventListener("seeked", begin, { once: true });
    else if (base.readyState < 2) base.addEventListener("canplay", begin, { once: true });
    else begin();
  }
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setStatus("Copied for the composer");
    } catch {
      setStatus("Clipboard unavailable. Select the request below.");
    }
  }
  const request = [
    "Original brief for context only",
    brief,
    "Version history",
    ...cuts.map((item, i) =>
      [
        `Version ${i + 1} · ${item.name} · ${timecode(item.duration)} · ${item.size}`,
        item.prompt,
        ...item.notes.map((n) => `${timecode(n.time)} ${n.text}`),
      ]
        .filter(Boolean)
        .join("\n"),
    ),
    "Next request",
    `Use version ${selected + 1} for the next edit. Keep its audio.`,
    ...(layer
      ? [`Dissolve to ${layer.clip.name} from ${timecode(start)} to ${timecode(end)}.`]
      : []),
  ].join("\n");
  return (
    <section
      ref={section}
      data-video-editor=""
      data-unsaved-video={changed || exporting ? "" : undefined}
      data-viewer-escape="own"
      className="ve"
      aria-label="Video editor"
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div className="ve-inner">
        <header>
          <strong>
            <Scissors /> Edit video
          </strong>
          {changed && <small data-video-save={saving}>{SAVE_STATE[saving]}</small>}
          <button
            type="button"
            aria-pressed={compare}
            disabled={exporting}
            onClick={() => {
              seek(time);
              setCompare(!compare);
            }}
          >
            {compare ? "Compare" : "Solo"}
          </button>
          <label className="ve-button">
            <Plus /> Add cuts
            <input
              disabled={exporting}
              aria-label="Add cuts"
              type="file"
              multiple
              accept="video/*"
              onChange={(e) => {
                const picked = Array.from(e.target.files ?? []);
                if (picked.length + cuts.length > 8) {
                  setStatus("Compare up to eight videos at a time.");
                  e.target.value = "";
                  return;
                }
                e.target.value = "";
                seek(time);
                const added = picked.map((file) => {
                  const stored = store(file);
                  return clip(stored.src, file.name, randomUUID(), stored.file);
                });
                setCuts((list) => [...list, ...added]);
                setCompare(true);
              }}
            />
          </label>
          <button
            className="ve-primary"
            disabled={!ready || playing || exporting || cut.playbackOnly}
            onClick={() => play(true)}
          >
            <Download /> Export WebM
          </button>
        </header>
        {!src && <div role="alert">Source unavailable. Local cuts and notes are still here.</div>}
        {cut.playbackOnly && !cut.failed && (
          <>
            <small>
              Playback only. Retry loading or add a local copy for audio levels and export.
            </small>
            <button
              disabled={playing || exporting}
              onClick={() => patch(selected, { playbackOnly: false, failed: false, duration: 0 })}
            >
              Retry with export
            </button>
          </>
        )}
        <div ref={stage} className="ve-stage" data-solo={!compare}>
          {cuts.map((item, i) => (
            <button
              key={item.id}
              disabled={exporting}
              className="ve-cut"
              aria-pressed={selected === i}
              onClick={() => choose(i)}
            >
              <span
                className="ve-picture"
                style={{
                  aspectRatio: item.size.replace(" × ", " / ") || "16 / 9",
                  maxWidth: item.size
                    ? "calc(48vh * " + item.size.replace(" × ", " / ") + ")"
                    : "100%",
                }}
              >
                <video
                  ref={(el) => {
                    if (el) videos.current.set(i, el);
                    else videos.current.delete(i);
                  }}
                  key={item.playbackOnly ? "playback" : "capture"}
                  crossOrigin={item.playbackOnly ? undefined : "anonymous"}
                  muted={i !== selected}
                  playsInline
                  preload="auto"
                  src={i === 0 && !src ? undefined : item.src.split("#")[0] || undefined}
                  onDurationChange={(e) => {
                    const v = e.currentTarget;
                    if (
                      item.duration ||
                      !Number.isFinite(v.duration) ||
                      !v.duration ||
                      !v.videoWidth
                    )
                      return;
                    patch(i, { duration: v.duration, size: v.videoWidth + " × " + v.videoHeight });
                    v.currentTime = Math.min(time, v.duration);
                  }}
                  onLoadedMetadata={(e) => {
                    const v = e.currentTarget;
                    if (v.duration === Infinity) {
                      v.currentTime = Number.MAX_SAFE_INTEGER;
                      return;
                    }
                    if (!Number.isFinite(v.duration) || !v.duration) {
                      patch(i, { failed: true });
                      return;
                    }
                    patch(i, { duration: v.duration, size: v.videoWidth + " × " + v.videoHeight });
                    v.currentTime = Math.min(time, v.duration);
                  }}
                  onError={(event) => {
                    // A public video can allow normal viewing but deny canvas and Web Audio.
                    // Retry only the original remote URL, never a selected local file.
                    const video = event.currentTarget;
                    const copy = files.current.get(item.file ?? "");
                    if (i === 0 && src === linked && copy) {
                      if (selected === 0) run.current?.cancel();
                      setCopySrc(own(copy));
                      return;
                    }
                    if (
                      i === 0 &&
                      src &&
                      !item.playbackOnly &&
                      /^https?:/i.test(item.src) &&
                      new URL(video.src).origin !== window.location.origin
                    ) {
                      const graph = graphs.current.get(video);
                      if (graph) {
                        void graph.context.close();
                        graphs.current.delete(video);
                      }
                      patch(i, { playbackOnly: true, failed: false, duration: 0 });
                    } else patch(i, { failed: true });
                    if (i === selected) run.current?.cancel();
                  }}
                  onWaiting={() => {
                    if (exporting && i === selected && !videos.current.get(i)?.seeking && time > 0)
                      run.current?.cancel();
                  }}
                />
                {insert?.owner === i && (
                  <video
                    className="ve-layer"
                    key={insert.clip.src}
                    ref={overlay}
                    muted
                    playsInline
                    preload="auto"
                    src={insert.clip.src}
                    style={{
                      opacity:
                        selected === i && !insert.clip.failed ? dissolve(time, start, end) : 0,
                    }}
                    onLoadedMetadata={(e) => {
                      if (e.currentTarget.duration === Infinity)
                        e.currentTarget.currentTime = Number.MAX_SAFE_INTEGER;
                    }}
                    onDurationChange={(e) => {
                      const duration = e.currentTarget.duration;
                      if (duration === Infinity) return;
                      e.currentTarget.currentTime = 0;
                      setInsert(
                        (old) =>
                          old && {
                            ...old,
                            clip: {
                              ...old.clip,
                              duration,
                              failed: !Number.isFinite(duration) || duration <= 0,
                            },
                          },
                      );
                    }}
                    onError={() => {
                      run.current?.cancel();
                      setInsert((old) => old && { ...old, clip: { ...old.clip, failed: true } });
                    }}
                  />
                )}
              </span>
              <b>
                {i + 1} · {item.name}
              </b>
              <small>
                {item.failed
                  ? "Cannot open this file"
                  : item.size
                    ? item.size +
                      " · " +
                      timecode(item.duration) +
                      " · " +
                      item.notes.length +
                      " notes"
                    : "Loading…"}
              </small>
            </button>
          ))}
        </div>
        <div className="ve-row">
          <button
            aria-label="Previous frame"
            disabled={!ready || exporting}
            onClick={() => seek(time - 1 / fps)}
          >
            <ChevronLeft />
          </button>
          <button
            className="ve-primary"
            disabled={!ready || (exporting && !playing)}
            onClick={() => (playing ? run.current?.cancel(true) : play())}
          >
            {playing ? <Pause /> : <Play />}
            {exporting ? "Cancel" : playing ? "Pause" : "Play"}
          </button>
          <button
            aria-label="Next frame"
            disabled={!ready || exporting}
            onClick={() => seek(time + 1 / fps)}
          >
            <ChevronRight />
          </button>
          <select
            aria-label="Frame step rate"
            value={fps}
            disabled={exporting}
            onChange={(e) => setFps(Number(e.target.value))}
          >
            {[23.976, 24, 25, 29.97, 30, 50, 59.94, 60].map((n) => (
              <option key={n} value={n}>
                {n} fps
              </option>
            ))}
          </select>
          <strong>{timecode(time)}</strong> / {timecode(cut.duration)}
          <meter aria-label="Audio peak" ref={level} min={0} max={1} value={0} />
        </div>
        <div className="ve-tracks">
          <div className="ve-base">{cut.name}</div>
          <div className="ve-track">
            {layer && cut.duration > 0 && (
              <span
                style={{
                  left: (start / cut.duration) * 100 + "%",
                  width: ((end - start) / cut.duration) * 100 + "%",
                }}
              >
                {layer.clip.name}
              </span>
            )}
          </div>
          {cut.duration > 0 &&
            cut.notes.map((n) => (
              <span
                key={n.id}
                className="ve-marker"
                style={{ left: (n.time / cut.duration) * 100 + "%" }}
              />
            ))}
          <i style={{ left: (cut.duration ? (time / cut.duration) * 100 : 0) + "%" }} />
          <input
            type="range"
            min="0"
            step="0.001"
            max={cut.duration}
            value={time}
            aria-label="Playhead"
            disabled={!cut.duration || exporting}
            onChange={(e) => seek(Number(e.target.value))}
          />
        </div>
        <div className="ve-row">
          <label className="ve-button">
            <Layers />
            {insert ? "Replace insert" : "Insert at playhead"}
            <input
              aria-label="Insert at playhead"
              type="file"
              accept="video/*"
              disabled={exporting || !cut.duration || time >= cut.duration}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (!file) return;
                seek(time);
                if (insert) {
                  URL.revokeObjectURL(insert.clip.src);
                  urls.current.delete(insert.clip.src);
                }
                const stored = store(file);
                setInsert({
                  clip: clip(stored.src, file.name, randomUUID(), stored.file),
                  at: time,
                  owner: selected,
                });
              }}
            />
          </label>
          {insert ? (
            <>
              <button
                disabled={exporting}
                onClick={() => {
                  select(insert.owner);
                  seek(insert.at, insert.owner);
                }}
              >
                V{insert.owner + 1} · {timecode(insert.at)} ·{" "}
                {insert.clip.failed ? "Unavailable" : insert.clip.name}
              </button>
              {layer && (
                <button
                  disabled={exporting || time >= cut.duration}
                  onClick={() => {
                    seek(time);
                    if (overlay.current) overlay.current.currentTime = 0;
                    setInsert({ ...layer, at: time });
                  }}
                >
                  Move to playhead
                </button>
              )}
              <button
                disabled={exporting}
                onClick={() => {
                  seek(time);
                  URL.revokeObjectURL(insert.clip.src);
                  urls.current.delete(insert.clip.src);
                  setInsert(null);
                }}
              >
                Remove insert
              </button>
            </>
          ) : (
            <small>Picture only · keeps original audio</small>
          )}
        </div>
        <form
          className="ve-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (!note.trim() || !ready || exporting) return;
            patch(selected, {
              notes: [...cut.notes, { id: randomUUID(), time, text: note.trim() }],
            });
            setNote("");
          }}
        >
          <input
            aria-label="Timed comment"
            placeholder={"Comment on version " + (selected + 1) + " at " + timecode(time)}
            value={note}
            onFocus={() => {
              if (!exporting) seek(time);
            }}
            onChange={(e) => setNote(e.target.value)}
            disabled={exporting}
          />
          <button disabled={!ready || !note.trim() || exporting}>Add note</button>
          <button type="button" onClick={() => void copy(request)}>
            <Copy /> Copy request
          </button>
        </form>
        {cut.notes.map((n) => (
          <div className="ve-row" key={n.id}>
            <button disabled={exporting} onClick={() => seek(n.time)}>
              {timecode(n.time)}
            </button>
            <span>{n.text}</span>
            <button
              onClick={() =>
                patch(selected, { notes: cut.notes.filter((other) => other.id !== n.id) })
              }
            >
              Delete
            </button>
          </div>
        ))}
        <div role="status">{status}</div>
        {output.src && (
          <div className="ve-row">
            <video
              ref={preview}
              onPlay={() => run.current?.cancel()}
              controls
              playsInline
              aria-label="Export preview"
              src={output.src}
            />
            <a download="persi-cut.webm" href={output.src}>
              Save last export
            </a>
          </div>
        )}
        <details onToggle={(e) => e.currentTarget.open && listOthers()}>
          <summary>Brief and version history</summary>
          <textarea
            aria-label="Shared brief"
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
          />
          <div className="ve-row">
            <button onClick={() => void copy(brief)}>Copy brief</button>
            <button
              onClick={() => {
                const link = document.createElement("a");
                link.href = own(new Blob([request], { type: "text/plain" }));
                link.download = "persi-review.txt";
                link.click();
              }}
            >
              Save review
            </button>
            {changed && saveState !== "failed" && (
              <button
                disabled={exporting}
                onClick={async () => {
                  const confirmed = await requestConfirmDialog(
                    "Delete this video edit? Its notes, added cuts and export are removed from this device. The original video stays.",
                    { confirmLabel: "Delete edit", variant: "destructive" },
                  );
                  if (!confirmed) return;
                  run.current?.cancel();
                  const result = await handle.remove();
                  if (result === "failed") {
                    setStatus("Could not delete this edit.");
                    return;
                  }
                  if (result === "changed")
                    toastManager.add({
                      type: "warning",
                      title: "Video edit not deleted",
                      description: "Another window changed it. This is what it holds now.",
                    });
                  onReload();
                }}
              >
                Delete edit
              </button>
            )}
          </div>
          <textarea
            aria-label="Version prompt"
            placeholder="Prompt used for this version"
            value={cut.prompt}
            onChange={(e) => patch(selected, { prompt: e.target.value })}
          />
          <pre>{request}</pre>
          {others.length > 0 && (
            <div className="ve-row" aria-label="Other saved edits" role="group">
              <small>Other saved edits</small>
              {others.map((edit) => (
                <button key={edit.id} disabled={exporting} onClick={() => resumeVideoEdit(edit)}>
                  {edit.item.name}
                </button>
              ))}
            </div>
          )}
        </details>
      </div>
    </section>
  );
}
