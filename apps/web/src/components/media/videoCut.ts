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

/** Keeps a video at the playing cut's position. */
export function follow(v: HTMLVideoElement, position: number, failed: () => void) {
  if (!Number.isFinite(v.duration) || v.error) return;
  // One that ran a moment ahead has ended already. play() would restart it
  // at zero, which an export then reads as a stall.
  if (position >= v.duration || (v.ended && v.duration - position < 0.15)) {
    v.pause();
    return;
  }
  if (Math.abs(v.currentTime - position) > 0.09) v.currentTime = position;
  if (v.paused) void v.play().catch(failed);
}

// Chrome can return a live but permanently silent captureStream track after
// playback ends. Keep one audio graph per element across seeks and exports.
export function connectAudio(video: HTMLVideoElement) {
  const context = new AudioContext();
  const source = context.createMediaElementSource(video);
  const analyser = context.createAnalyser();
  const destination = context.createMediaStreamDestination();
  source.connect(analyser);
  analyser.connect(context.destination);
  source.connect(destination);
  return { context, analyser, destination };
}

// Capture the chosen cut's original sound. The insert is picture only.
// The caller owns transport and cancels on stalls, hidden windows and unmount.
export function recordCut(
  base: HTMLVideoElement,
  sound: MediaStream,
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
  function compose() {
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
  compose();
  // Chromium packetizes Opus in 60 ms groups. Hold two 30 fps frames
  // to keep the canvas on the audio clock, including across repeated takes.
  const output = canvas.cloneNode() as HTMLCanvasElement;
  const buffer = canvas.cloneNode() as HTMLCanvasElement;
  const target = output.getContext("2d");
  const delayed = buffer.getContext("2d");
  if (!target || !delayed) throw new Error("Canvas unavailable");
  target.drawImage(canvas, 0, 0);
  delayed.drawImage(canvas, 0, 0);
  let lastFrame = 0;
  const paint = (time = base.currentTime) => {
    const frame = Math.floor(time * 30);
    if (frame === lastFrame) return;
    lastFrame = frame;
    target.drawImage(buffer, 0, 0);
    delayed.drawImage(canvas, 0, 0);
    compose();
  };
  const stream = output.captureStream(30);
  const release = () => stream.getTracks().forEach((track) => track.stop());
  try {
    sound.getAudioTracks().forEach((track) => stream.addTrack(track.clone()));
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
    target.drawImage(canvas, 0, 0);
    return { paint, stop };
  } catch (error) {
    release();
    throw error;
  }
}
