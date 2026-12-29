import { MAC_JARVIS2_CONTROL_NAME, MAC_LIVE_CONTROL_NAME } from "./mac-live-control.ts";

/**
 * The DMG's image format: lzfse. About 1.4 % smaller than electron-builder's default UDZO and
 * faster to copy the app out of (increment 2102, D-02). Mounts on macOS 10.11 and later.
 */
export const MAC_DMG_FORMAT = "ULFO";

/**
 * The voice helpers that link sherpa-onnx and ONNX Runtime statically and leave swiftc with
 * about 12 MB of local symbols each. `strip -x` drops only local symbols: the global ones, the
 * Swift metadata sections and the linker's ad-hoc signature (which strip rewrites) stay, and the
 * real signature is applied later by electron-builder over the stripped file.
 */
export const MAC_STRIPPED_VOICE_HELPERS: ReadonlySet<string> = new Set([
  MAC_LIVE_CONTROL_NAME,
  MAC_JARVIS2_CONTROL_NAME,
]);

/** The `xcrun` arguments that strip one staged helper, or null when it ships as built. */
export function macVoiceHelperStripArgs(
  name: string,
  binaryPath: string,
): readonly string[] | null {
  return MAC_STRIPPED_VOICE_HELPERS.has(name) ? ["strip", "-x", binaryPath] : null;
}
