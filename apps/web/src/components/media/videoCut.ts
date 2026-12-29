export function timecode(seconds: number) {
  const ms = Math.round(seconds * 1000);
  return (
    [Math.floor(ms / 60000), Math.floor(ms / 1000) % 60]
      .map((n) => String(n).padStart(2, "0"))
      .join(":") +
    "." +
    String(ms % 1000).padStart(3, "0")
  );
}

export function dissolve(time: number, start: number, end: number) {
  const fade = Math.min(0.22, (end - start) / 2);
  if (fade <= 0) return 0;
  const t = Math.max(0, Math.min(1, (time - start) / fade, (end - time) / fade));
  return t * t * (3 - 2 * t);
}

type Capturable = HTMLVideoElement & { captureStream?: () => MediaStream };

export function audioStream(video: Capturable) {
  const stream = video.captureStream?.();
  if (!stream) throw new Error("Media capture unavailable");
  for (const track of stream.getVideoTracks()) track.stop();
  return stream;
}

// Capture the chosen cut's original sound. The insert is picture only.
// The caller owns transport and cancels on stalls, hidden windows and unmount.
export function recordCut(
  base: HTMLVideoElement,
  overlay: HTMLVideoElement | null,
  start: number,
  end: number,
  finish: (file: Blob | null) => void,
) {
  const canvas = document.createElement("canvas");
  canvas.width = base.videoWidth;
  canvas.height = base.videoHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx || !MediaRecorder.isTypeSupported("video/webm;codecs=vp8,opus"))
    throw new Error("WebM unavailable");
  function paint() {
    if (!ctx) return;
    ctx.drawImage(base, 0, 0);
    const opacity = dissolve(base.currentTime, start, end);
    if (!overlay || opacity === 0) return;
    const w = canvas.width,
      h = canvas.height;
    const scale = Math.max(w / overlay.videoWidth, h / overlay.videoHeight);
    const width = overlay.videoWidth * scale,
      height = overlay.videoHeight * scale;
    ctx.globalAlpha = opacity;
    ctx.drawImage(overlay, (w - width) / 2, (h - height) / 2, width, height);
    ctx.globalAlpha = 1;
  }
  paint();
  const stream = canvas.captureStream(30);
  const release = () => stream.getTracks().forEach((track) => track.stop());
  try {
    const sound = audioStream(base);
    sound.getAudioTracks().forEach((track) => stream.addTrack(track));
    const recorder = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp8,opus" });
    const chunks: Blob[] = [];
    let complete = false;
    let size = 0;
    const stop = (success: boolean) => {
      if (recorder.state === "inactive") return;
      complete = success;
      recorder.stop();
    };
    recorder.ondataavailable = (event) => {
      size += event.data.size;
      if (size > 512 * 1024 * 1024) {
        complete = false;
        stop(false);
      } else chunks.push(event.data);
    };
    recorder.onerror = () => {
      complete = false;
      stop(false);
    };
    recorder.onstop = () => {
      release();
      finish(complete && size ? new Blob(chunks, { type: "video/webm" }) : null);
    };
    recorder.start(500);
    paint();
    return { paint, stop };
  } catch (error) {
    release();
    throw error;
  }
}
