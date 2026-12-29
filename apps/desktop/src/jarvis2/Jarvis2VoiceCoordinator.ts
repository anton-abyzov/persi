/**
 * Echo-safe half-duplex voice input (Slot 1) and replaceable output voice (Slot 4) coordinator.
 *
 * - Mutes the microphone while spoken output is active when `halfDuplexEchoSafe` is true,
 *   preventing self-triggering loops without requiring hardware AEC.
 * - Immediately cancels output speech on hardware-priority stop (`esc_double_tap`, `mouse_move`,
 *   `stop_button`) or user barge-in.
 * - Keeps microphone listening after spoken reply completes until the user explicitly stops it.
 */
import type {
  Jarvis2SpeechInputId,
  Jarvis2VoiceOutputId,
} from "@specweave-studio/shared/jarvis2/protocol";
import type { Jarvis2TakeoverReason } from "@specweave-studio/shared/jarvis2/safetyAndCommands";

export type Jarvis2MicState = "idle" | "listening" | "muted_for_tts" | "stopped";
export type Jarvis2TtsState = "idle" | "speaking";

export interface Jarvis2VoiceTransport {
  readonly startListening: (engine: Jarvis2SpeechInputId) => Promise<void>;
  readonly stopListening: () => Promise<void>;
  readonly speak: (
    engine: Jarvis2VoiceOutputId,
    text: string,
    voiceName: string | null,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly stopSpeaking: () => Promise<void>;
}

export class Jarvis2VoiceCoordinator {
  private micState: Jarvis2MicState = "idle";
  private ttsState: Jarvis2TtsState = "idle";
  private readonly transport: Jarvis2VoiceTransport;
  private readonly halfDuplexEchoSafe: boolean;
  private speechEngine: Jarvis2SpeechInputId;
  private voiceOutput: Jarvis2VoiceOutputId;
  private voiceName: string | null;
  /** Bumped by every stop, so an await that started before it never reopens the microphone. */
  private stopEpoch = 0;
  /** Replies speaking now; the microphone reopens only after the last of them ends. */
  private speaking = 0;
  private resumeMicAfterSpeech = false;

  constructor(options: {
    readonly transport: Jarvis2VoiceTransport;
    readonly speechEngine: Jarvis2SpeechInputId;
    readonly voiceOutput: Jarvis2VoiceOutputId;
    readonly voiceName: string | null;
    readonly halfDuplexEchoSafe: boolean;
  }) {
    this.transport = options.transport;
    this.speechEngine = options.speechEngine;
    this.voiceOutput = options.voiceOutput;
    this.voiceName = options.voiceName;
    this.halfDuplexEchoSafe = options.halfDuplexEchoSafe;
  }

  get state(): {
    readonly mic: Jarvis2MicState;
    readonly tts: Jarvis2TtsState;
    readonly speechEngine: Jarvis2SpeechInputId;
    readonly voiceOutput: Jarvis2VoiceOutputId;
  } {
    return {
      mic: this.micState,
      tts: this.ttsState,
      speechEngine: this.speechEngine,
      voiceOutput: this.voiceOutput,
    };
  }

  async replaceEngines(next: {
    readonly speechEngine?: Jarvis2SpeechInputId;
    readonly voiceOutput?: Jarvis2VoiceOutputId;
    readonly voiceName?: string | null;
  }): Promise<void> {
    if (next.speechEngine !== undefined) this.speechEngine = next.speechEngine;
    if (next.voiceOutput !== undefined) this.voiceOutput = next.voiceOutput;
    if (next.voiceName !== undefined) this.voiceName = next.voiceName;
    if (this.micState === "listening") {
      const epoch = this.stopEpoch;
      await this.transport.stopListening();
      if (epoch !== this.stopEpoch || this.micState !== "listening") return;
      await this.openMic(epoch);
    }
  }

  async startSession(): Promise<void> {
    await this.openMic(this.stopEpoch);
  }

  /** Starts listening, unless a stop came while it started: then it closes the mic again. */
  private async openMic(epoch: number): Promise<void> {
    await this.transport.startListening(this.speechEngine);
    if (epoch !== this.stopEpoch || this.isMicStopped()) {
      await this.transport.stopListening().catch(() => undefined);
      return;
    }
    this.micState = "listening";
  }

  markMicOpen(): void {
    if (this.micState === "idle") {
      this.micState = "listening";
    }
  }

  markMicClosed(): void {
    if (this.micState === "listening") {
      this.micState = "idle";
    }
  }

  private isMicStopped(): boolean {
    return this.micState === "stopped";
  }

  async speakReply(text: string, signal?: AbortSignal): Promise<void> {
    const trimmed = text.trim();
    if (trimmed.length === 0 || signal?.aborted || this.isMicStopped()) return;

    const epoch = this.stopEpoch;
    this.speaking += 1;
    try {
      if (this.micState === "listening" && this.halfDuplexEchoSafe) {
        this.micState = "muted_for_tts";
        this.resumeMicAfterSpeech = true;
        await this.transport.stopListening();
        if (epoch !== this.stopEpoch || this.isMicStopped()) return;
      }

      this.ttsState = "speaking";
      await this.transport.speak(this.voiceOutput, trimmed, this.voiceName, signal);
    } finally {
      this.speaking -= 1;
      // Another reply still speaking keeps the mic muted; it reopens after the last one.
      if (this.speaking === 0) {
        this.ttsState = "idle";
        const resume = this.resumeMicAfterSpeech;
        this.resumeMicAfterSpeech = false;
        if (
          resume &&
          this.micState === "muted_for_tts" &&
          epoch === this.stopEpoch &&
          !signal?.aborted
        ) {
          try {
            await this.openMic(epoch);
          } catch {
            if (this.micState === "muted_for_tts") this.micState = "idle";
          }
        }
      }
    }
  }

  async handleTakeover(_reason: Jarvis2TakeoverReason): Promise<void> {
    await this.stopEverything();
  }

  async stopAll(): Promise<void> {
    await this.stopEverything();
  }

  private async stopEverything(): Promise<void> {
    // Synchronous, before any await: a start or reply resuming the mic sees the stop.
    this.stopEpoch += 1;
    const micState = this.micState;
    this.micState = "stopped";
    this.resumeMicAfterSpeech = false;
    if (this.ttsState === "speaking") {
      await this.transport.stopSpeaking();
      this.ttsState = "idle";
    }
    if (micState === "listening" || micState === "muted_for_tts") {
      await this.transport.stopListening();
    }
  }
}
