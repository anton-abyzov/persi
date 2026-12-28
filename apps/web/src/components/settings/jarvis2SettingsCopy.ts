import type {
  Jarvis2ModelProviderId,
  Jarvis2SpeechInputId,
  Jarvis2TextParserId,
  Jarvis2VoiceOutputId,
} from "@specweave-studio/shared/jarvis2/protocol";

// Keep the native menu compact without dropping capability or billing information.
export const optionNames = {
  "machine-chatgpt-codex": "ChatGPT plan",
  "openai-api": "OpenAI API",
  openrouter: "OpenRouter",
  "anthropic-api": "Anthropic API",
  "claude-code-subscription": "Claude Code",
  "local-openai-compatible": "Local (Ollama / MLX)",
  "apple-speech": "Apple Speech",
  "parakeet-local": "NVIDIA Parakeet v3",
  "whisper-local": "Whisper / MLX",
  "openai-transcribe": "OpenAI gpt-live-transcribe",
  "instant-deterministic": "Instant Mac commands",
  "fast-local-text": "Local parser",
  "planner-direct": "Send to model",
  "macos-avspeech": "Mac voice",
  "local-neural-tts": "Kokoro / Piper",
  "elevenlabs-tts": "ElevenLabs",
  "openai-tts": "OpenAI TTS",
} satisfies Record<
  Jarvis2ModelProviderId | Jarvis2SpeechInputId | Jarvis2TextParserId | Jarvis2VoiceOutputId,
  string
>;

export const speechNotes = {
  "apple-speech": "Audio stays on this Mac. No download needed.",
  "parakeet-local": "Uses the local download in Classic Persi Jarvis. Audio stays on this Mac.",
  "whisper-local": "Requires a local speech model.",
  "openai-transcribe": "Unavailable for listening. Choose Apple Speech or Parakeet.",
} satisfies Record<Jarvis2SpeechInputId, string>;

export const parserNotes = {
  "instant-deterministic": "Handle stop and app launch commands on this Mac first.",
  "fast-local-text": "Process text locally before sending it to the model.",
  "planner-direct": "Send requests directly to the model. Stop still works.",
} satisfies Record<Jarvis2TextParserId, string>;

export const cloudVoiceBilling =
  "Cloud voice is off by default. OpenAI TTS and ElevenLabs bill separately per character, outside the monthly planner cap.";
