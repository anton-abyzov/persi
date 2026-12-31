/**
 * 2101: Touch ID, Apple Watch or the account password before this Mac opens another machine's
 * screen, so an allowed laptop left unlocked does not open it for whoever sits there.
 *
 * It is a check on this Mac only. The other machine cannot tell that it ran, and a program that
 * acts as this app's own page is not stopped by it.
 */
export interface ViewerPersonCheckDeps {
  /** The system's own dialog: true once a person passed. */
  readonly ask: (reason: string) => Promise<boolean>;
  /** Whether that page still holds that view. A page that reloaded, closed or ended it does not. */
  readonly holds: (owner: number, token: string) => boolean;
}

export class ViewerPersonCheck {
  private readonly deps: ViewerPersonCheckDeps;
  /** The check of each view, passed or still up. One pass is good for that view and no other. */
  private readonly checks = new Map<string, Promise<boolean>>();
  /** One dialog at a time: a second could be answered in place of the first. */
  private line: Promise<unknown> = Promise.resolve();

  constructor(deps: ViewerPersonCheckDeps) {
    this.deps = deps;
  }

  /** `begun`: the page began this view before and has not ended it, so its check still counts. */
  async passes(owner: number, token: string, machine: string, begun: boolean): Promise<boolean> {
    const key = `${owner}:${token}`;
    const held = begun ? this.checks.get(key) : undefined;
    const check = held ?? this.ask(key, owner, token, machine);
    const passed = await check;
    // The view may have ended, or been begun afresh, while the dialog was up.
    if (this.checks.get(key) !== check) return false;
    if (passed && this.deps.holds(owner, token)) return true;
    this.checks.delete(key);
    return false;
  }

  /** Whether a newer check of this view is up or passed: then a failed older one ends nothing. */
  waits(owner: number, token: string): boolean {
    return this.checks.has(`${owner}:${token}`);
  }

  private ask(key: string, owner: number, token: string, machine: string): Promise<boolean> {
    for (const other of this.checks.keys()) {
      const cut = other.indexOf(":");
      if (!this.deps.holds(Number(other.slice(0, cut)), other.slice(cut + 1)))
        this.checks.delete(other);
    }
    const check: Promise<boolean> = this.line.then(async () => {
      // Waited behind another dialog: nobody is asked for a view that is gone.
      if (this.checks.get(key) !== check || !this.deps.holds(owner, token)) return false;
      try {
        return await this.deps.ask(`view the screen of "${machine}"`);
      } catch {
        return false;
      }
    });
    this.checks.set(key, check);
    this.line = check;
    return check;
  }
}
