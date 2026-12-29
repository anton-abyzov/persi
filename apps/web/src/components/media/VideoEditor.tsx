import { useEffect, useRef, useState } from "react";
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
import { connectAudio, dissolve, recordCut, timecode } from "./videoCut";
import "./videoEditor.css";

type Note = { time: number; text: string };
type Clip = {
  src: string;
  name: string;
  duration: number;
  size: string;
  prompt: string;
  notes: Note[];
  failed: boolean;
  playbackOnly?: boolean;
};
function clip(src: string, name: string): Clip {
  return { src, name, duration: 0, size: "", prompt: "", notes: [], failed: false };
}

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

export default function VideoEditor({ src, name }: { src: string | null; name: string }) {
  const [cuts, setCuts] = useState(() => [clip(src ?? "", name)]);
  const [selected, select] = useState(0);
  const [compare, setCompare] = useState(true);
  const stage = useRef<HTMLDivElement>(null);
  useEffect(() => {
    stage.current?.children[selected]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selected, compare]);
  const [time, setTime] = useState(0);
  const [fps, setFps] = useState(30);
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const note = drafts[selected] ?? "";
  const setNote = (value: string) => setDrafts((old) => ({ ...old, [selected]: value }));
  const [insert, setInsert] = useState<{ clip: Clip; at: number; owner: number } | null>(null);
  const [playing, setPlaying] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [output, setOutput] = useState("");
  const [status, setStatus] = useState("");
  const initialBrief =
    "Use " +
    name +
    ". Edit the same intro independently with Astra, Claude and Gemini. Use the same footage and prior approved edits. Save three separate cuts and keep the originals.";
  const [brief, setBrief] = useState(initialBrief);
  const graphs = useRef(new Map<HTMLVideoElement, ReturnType<typeof connectAudio>>());
  const active = useRef(false);
  const urls = useRef(new Set<string>());
  const videos = useRef(new Map<number, HTMLVideoElement>());
  const preview = useRef<HTMLVideoElement>(null);
  const overlay = useRef<HTMLVideoElement>(null);
  const level = useRef<HTMLMeterElement>(null);
  const run = useRef<{ cancel: (byUser?: boolean) => void } | null>(null);
  const cut = cuts[selected]!;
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
            i === 0 ? { ...item, src, failed: false, playbackOnly: false } : item,
          ),
    );
  }, [src, playing, exporting, selected]);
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
    function sync(v: HTMLVideoElement, position: number) {
      if (!Number.isFinite(v.duration) || v.error) return;
      if (position >= v.duration) {
        v.pause();
        return;
      }
      if (Math.abs(v.currentTime - position) > 0.09) v.currentTime = position;
      if (v.paused)
        void v.play().catch(() => {
          if (!stopped) {
            stop();
            setStatus("Could not start synchronized playback.");
          }
        });
    }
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
            const url = own(file);
            if (output) {
              URL.revokeObjectURL(output);
              urls.current.delete(output);
            }
            setOutput(url);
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
      data-unsaved-video={
        cuts.length > 1 ||
        insert ||
        output ||
        exporting ||
        cut.notes.length ||
        cut.prompt ||
        note ||
        brief !== initialBrief
          ? ""
          : undefined
      }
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
                const files = Array.from(e.target.files ?? []);
                if (files.length + cuts.length > 8) {
                  setStatus("Compare up to eight videos at a time.");
                  e.target.value = "";
                  return;
                }
                e.target.value = "";
                seek(time);
                const added = files.map((file) => clip(own(file), file.name));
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
              key={i}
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
            cut.notes.map((n, index) => (
              <span
                key={index}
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
                setInsert({ clip: clip(own(file), file.name), at: time, owner: selected });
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
            patch(selected, { notes: [...cut.notes, { time, text: note.trim() }] });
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
        {cut.notes.map((n, i) => (
          <div className="ve-row" key={i}>
            <button disabled={exporting} onClick={() => seek(n.time)}>
              {timecode(n.time)}
            </button>
            <span>{n.text}</span>
            <button
              onClick={() =>
                patch(selected, { notes: cut.notes.filter((_, index) => index !== i) })
              }
            >
              Delete
            </button>
          </div>
        ))}
        <div role="status">{status}</div>
        {output && (
          <div className="ve-row">
            <video
              ref={preview}
              onPlay={() => run.current?.cancel()}
              controls
              playsInline
              aria-label="Export preview"
              src={output}
            />
            <a download="persi-cut.webm" href={output}>
              Save last export
            </a>
          </div>
        )}
        <details>
          <summary>Brief and version history · copy before closing</summary>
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
          </div>
          <textarea
            aria-label="Version prompt"
            placeholder="Prompt used for this version"
            value={cut.prompt}
            onChange={(e) => patch(selected, { prompt: e.target.value })}
          />
          <pre>{request}</pre>
        </details>
      </div>
    </section>
  );
}
