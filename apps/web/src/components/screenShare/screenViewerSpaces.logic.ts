type ScrollSample = Pick<
  WheelEvent,
  | "timeStamp"
  | "deltaX"
  | "deltaY"
  | "deltaMode"
  | "ctrlKey"
  | "shiftKey"
  | "altKey"
  | "metaKey"
  | "buttons"
> & { readonly momentum?: boolean };

// Wheel events have no portable finger count or gesture end. Use the scroll direction
// reported by the device, so the user's natural scrolling preference still applies.
const QUIET_MS = 180;
const TRAVEL_PX = 60;

export class SpaceSwipe {
  private last = -Infinity;
  private x = 0;
  private y = 0;
  private finished = false;

  /** Ignore the rest of a gesture that crossed a focus or target boundary. */
  cancel(at = this.last) {
    this.last = at;
    this.finished = true;
  }

  take(event: ScrollSample): "space_left" | "space_right" | null {
    if (event.timeStamp - this.last >= QUIET_MS) {
      this.x = 0;
      this.y = 0;
      this.finished = false;
    }
    this.last = event.timeStamp;
    if (
      event.momentum ||
      event.deltaMode !== 0 ||
      event.buttons !== 0 ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      event.metaKey
    )
      this.cancel();
    if (this.finished) return null;

    this.x += event.deltaX;
    this.y += Math.abs(event.deltaY);
    // Reject a diagonal or vertical start even if the fingers arc sideways later.
    if (this.y >= 10 && Math.abs(this.x) < 2 * this.y) this.cancel();
    if (this.finished || Math.abs(this.x) < TRAVEL_PX) return null;
    this.finished = true;
    return this.x < 0 ? "space_left" : "space_right";
  }
}
