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
      await this.transport.stopListening();
      await this.transport.startListening(this.speechEngine);
    }
  }

  async startSession(): Promise<void> {
    await this.transport.startListening(this.speechEngine);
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

    const wasListening = this.micState === "listening";
    if (wasListening && this.halfDuplexEchoSafe) {
      await this.transport.stopListening();
      if (this.isMicStopped()) return;
      this.micState = "muted_for_tts";
    }

    this.ttsState = "speaking";
    try {
      await this.transport.speak(this.voiceOutput, trimmed, this.voiceName, signal);
    } finally {
      this.ttsState = "idle";
      if (wasListening && this.micState === "muted_for_tts" && !signal?.aborted) {
        try {
          await this.transport.startListening(this.speechEngine);
          this.micState = "listening";
        } catch {
          this.micState = "idle";
        }
      }
    }
  }

  async handleTakeover(_reason: Jarvis2TakeoverReason): Promise<void> {
    if (this.ttsState === "speaking") {
      await this.transport.stopSpeaking();
      this.ttsState = "idle";
    }
    if (this.micState === "listening" || this.micState === "muted_for_tts") {
      await this.transport.stopListening();
    }
    this.micState = "stopped";
  }

  async stopAll(): Promise<void> {
    if (this.ttsState === "speaking") {
      await this.transport.stopSpeaking();
      this.ttsState = "idle";
    }
    if (this.micState !== "stopped" && this.micState !== "idle") {
      await this.transport.stopListening();
    }
    this.micState = "stopped";
  }
}
