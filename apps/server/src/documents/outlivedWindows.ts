/** Windows whose live session ended because their document left its name. */

/** How many are remembered; the oldest are forgotten first. */
const REMEMBERED = 1_000;

export interface WindowPlace {
  readonly cwd: string;
  readonly relativePath: string;
}

/**
 * One of these windows joining again by itself is told once more why its
 * session ended: what it still has to send was made in the document that left,
 * and another file may be under the name now. A person opening the document
 * again does so under a new key, and joins.
 */
export class OutlivedWindows {
  readonly #reasons = new Map<string, string>();

  /** A window names the document by the path it opened, and itself by its key there. */
  static named(place: WindowPlace, sessionKey: string): string {
    return JSON.stringify([place.cwd, place.relativePath, sessionKey]);
  }

  add(windows: Iterable<string>, reason: string): void {
    for (const window of windows) this.#reasons.set(window, reason);
    for (const window of this.#reasons.keys()) {
      if (this.#reasons.size <= REMEMBERED) return;
      this.#reasons.delete(window);
    }
  }

  /** Why the session of a window ended, asked under its key or the one it had before. */
  reason(
    input: WindowPlace & { readonly sessionKey: string; readonly continues?: string },
  ): string | undefined {
    const known = (key: string) => this.#reasons.get(OutlivedWindows.named(input, key));
    return (
      known(input.sessionKey) ??
      (input.continues === undefined ? undefined : known(input.continues))
    );
  }
}
