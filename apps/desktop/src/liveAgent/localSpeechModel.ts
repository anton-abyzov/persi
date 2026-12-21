// @effect-diagnostics nodeBuiltinImport:off -- Called from the session, outside any Effect fiber.
/**
 * Where the local speech model lives for Persi Jarvis, resolved in the desktop's main process.
 *
 * The server downloads it to `<baseDir>/voice/parakeet-tdt-0.6b-v3-int8` (`SpeechModelService`),
 * where `baseDir` is the home of the server this app talks to. The helper gets that folder in
 * `hello`; when it cannot load the files, this app leaves a `load-failed` marker there, and the
 * server reads it on the next status to show the model's own error in Settings.
 *
 * The folder and marker names repeat `apps/server/src/speechModel/speechModelDownload.ts`
 * (`PARAKEET_V3_FOLDER`, `SPEECH_MODEL_LOAD_FAILED_MARKER`): the desktop cannot import server code.
 *
 * On a PC (increment 1954) the server downloads the same files to the same place under its home,
 * and the desktop hands the Windows helper that folder as a drive path.
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  type LiveAgentPlatform,
  windowsSpeechModelFolderUnder,
} from "@specweave-studio/shared/liveAgent/protocol";

export const LOCAL_SPEECH_MODEL_FOLDER = "parakeet-tdt-0.6b-v3-int8";
export const LOCAL_SPEECH_LOAD_FAILED_MARKER = "load-failed";

/** The model folder under a server home. Absolute, as `hello` requires. */
export function localSpeechModelFolder(baseDir: string): string {
  return NodePath.resolve(baseDir, "voice", LOCAL_SPEECH_MODEL_FOLDER);
}

/**
 * The model folder to send the helper of `platform` in `hello`, or null when `hello` could not
 * carry it. On macOS it is `localSpeechModelFolder`. On a PC it is the folder the server offers
 * the model for (`windowsSpeechModelFolderUnder`): the home must already be an absolute drive path,
 * read as it was given, never resolved against the current folder first. A UNC, device, relative
 * or climbing home has no folder to send, and the helper answers `model_missing` as for a model
 * not downloaded yet; the server does not offer the model under such a home either.
 */
export function localSpeechModelFolderOn(
  baseDir: string,
  platform: LiveAgentPlatform = "macos",
): string | null {
  if (platform !== "windows") return localSpeechModelFolder(baseDir);
  return windowsSpeechModelFolderUnder(baseDir, LOCAL_SPEECH_MODEL_FOLDER);
}

/**
 * Leaves the `load-failed` marker in the model folder. Never creates the folder (a missing model
 * has nothing to report) and never throws: a session must not end over a note for Settings.
 */
export async function markLocalSpeechLoadFailed(folder: string): Promise<boolean> {
  try {
    if (!(await NodeFSP.stat(folder)).isDirectory()) return false;
    await NodeFSP.writeFile(NodePath.join(folder, LOCAL_SPEECH_LOAD_FAILED_MARKER), "", {
      mode: 0o600,
    });
    return true;
  } catch {
    return false;
  }
}
