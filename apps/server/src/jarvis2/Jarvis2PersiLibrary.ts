/**
 * The feature library (`docs/library.json`) bundled into the server for Jarvis 2's turn-time
 * Persi lookup. The JSON is imported through the bundler, so the server reads no file at run time.
 */
import {
  formatPersiLibraryLookup,
  lookupPersiLibrary,
  type PersiLibraryEntry,
} from "@specweave-studio/shared/jarvis2/persiKnowledge";

import library from "../../../../docs/library.json" with { type: "json" };

const LIBRARY_ENTRIES: readonly PersiLibraryEntry[] = (
  library as { readonly features: readonly PersiLibraryEntry[] }
).features;

/** Up to 4 library entries for a request that is about Persi itself; "" otherwise. */
export function persiLibraryContextFor(transcript: string): string {
  if (!/\bpersi\b/i.test(transcript)) return "";
  return formatPersiLibraryLookup(lookupPersiLibrary(LIBRARY_ENTRIES, transcript, 4));
}
