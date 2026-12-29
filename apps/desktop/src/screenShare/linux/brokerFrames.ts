/**
 * The link between the native broker and the session rules on Linux (2018),
 * as bytes: a 4-byte big-endian length of what follows, one type byte, the
 * payload. `brokerMessages.ts` says what each payload means.
 *
 * Both ends close the link on anything outside this table. A frame's type and
 * size are checked from its first five bytes, before room is made for it.
 */
export const BROKER_FRAME = {
  controlOpen: 0x01,
  /** One line of the helper protocol, both ways. */
  control: 0x02,
  controlClose: 0x03,
  controlEnded: 0x04,
  capture: 0x10,
  awake: 0x11,
  ask: 0x20,
  askCancel: 0x21,
  hostingOff: 0x22,
  desktopOpened: 0x30,
  desktopMessage: 0x31,
  desktopClosed: 0x32,
  picture: 0x90,
  displays: 0x91,
  session: 0x92,
  hello: 0x93,
  askAnswer: 0xa0,
} as const;

/** Which end reads a frame. */
export type BrokerDirection = "toBroker" | "toRules";

/** The largest payload, without the type byte. */
export const BROKER_MAX_PAYLOAD: Readonly<Record<BrokerDirection, number>> = {
  toBroker: 64 * 1024,
  toRules: 8 * 1024 * 1024,
};

const TYPES: Readonly<Record<BrokerDirection, ReadonlySet<number>>> = {
  toBroker: new Set([
    BROKER_FRAME.controlOpen,
    BROKER_FRAME.control,
    BROKER_FRAME.controlClose,
    BROKER_FRAME.capture,
    BROKER_FRAME.awake,
    BROKER_FRAME.ask,
    BROKER_FRAME.askCancel,
    BROKER_FRAME.hostingOff,
    BROKER_FRAME.desktopMessage,
    BROKER_FRAME.desktopClosed,
  ]),
  toRules: new Set([
    BROKER_FRAME.control,
    BROKER_FRAME.controlEnded,
    BROKER_FRAME.desktopOpened,
    BROKER_FRAME.desktopMessage,
    BROKER_FRAME.desktopClosed,
    BROKER_FRAME.picture,
    BROKER_FRAME.displays,
    BROKER_FRAME.session,
    BROKER_FRAME.hello,
    BROKER_FRAME.askAnswer,
  ]),
};

const HEAD_BYTES = 5;

/** The link broke its rules and must be closed. The message never holds a payload. */
export class BrokerLinkError extends Error {
  override readonly name = "BrokerLinkError";
}

const checkHead = (direction: BrokerDirection, type: number, payloadBytes: number): void => {
  if (!TYPES[direction].has(type))
    throw new BrokerLinkError(`unknown frame type 0x${type.toString(16)}`);
  if (payloadBytes > BROKER_MAX_PAYLOAD[direction]) throw new BrokerLinkError("frame too large");
};

/**
 * A frame's first five bytes, to write before a payload the caller keeps: a password line can
 * then be wiped where it is. Throws on a type or size the other end would refuse.
 */
export const encodeBrokerFrameHead = (
  direction: BrokerDirection,
  type: number,
  payloadBytes: number,
): Buffer => {
  checkHead(direction, type, payloadBytes);
  const head = Buffer.allocUnsafe(HEAD_BYTES);
  head.writeUInt32BE(payloadBytes + 1, 0);
  head[4] = type;
  return head;
};

/** A whole frame in a buffer of its own. */
export const encodeBrokerFrame = (
  direction: BrokerDirection,
  type: number,
  payload: Uint8Array = new Uint8Array(0),
): Buffer => {
  checkHead(direction, type, payload.length);
  const frame = Buffer.allocUnsafeSlow(HEAD_BYTES + payload.length);
  frame.writeUInt32BE(payload.length + 1, 0);
  frame[4] = type;
  frame.set(payload, HEAD_BYTES);
  return frame;
};

export interface BrokerFrame {
  readonly type: number;
  /** A view into the chunk it arrived in, or a buffer of its own when it came in several. */
  readonly payload: Uint8Array;
}

/**
 * Reads frames out of chunks of any size. A frame inside one chunk is not
 * copied; one that spans chunks is copied once. After it threw it reads
 * nothing more.
 */
export class BrokerFrameDecoder {
  private readonly direction: BrokerDirection;
  private readonly head = Buffer.alloc(HEAD_BYTES);
  private headFilled = 0;
  /** The payload under way, once its head was read and it did not fit in that chunk. */
  private body: Buffer | null = null;
  private bodyFilled = 0;
  private broken = false;

  constructor(direction: BrokerDirection) {
    this.direction = direction;
  }

  /** Part of a frame is waiting for the rest: an end of the link now cut it short. */
  get partial(): boolean {
    return this.headFilled > 0;
  }

  /** Calls `onFrame` for each frame completed, in order. Throws `BrokerLinkError`: close the link. */
  push(chunk: Uint8Array, onFrame: (frame: BrokerFrame) => void): void {
    if (this.broken) throw new BrokerLinkError("the link is already broken");
    try {
      let at = 0;
      while (at < chunk.length) {
        if (this.body === null) {
          const take = Math.min(HEAD_BYTES - this.headFilled, chunk.length - at);
          this.head.set(chunk.subarray(at, at + take), this.headFilled);
          this.headFilled += take;
          at += take;
          if (this.headFilled < HEAD_BYTES) return;
          const length = this.head.readUInt32BE(0);
          if (length === 0) throw new BrokerLinkError("frame without a type");
          const type = this.head[4]!;
          const size = length - 1;
          checkHead(this.direction, type, size);
          if (chunk.length - at < size) {
            this.body = Buffer.allocUnsafeSlow(size);
            this.bodyFilled = 0;
            continue;
          }
          const payload = chunk.subarray(at, at + size);
          at += size;
          this.headFilled = 0;
          onFrame({ type, payload });
          continue;
        }
        const body = this.body;
        const take = Math.min(body.length - this.bodyFilled, chunk.length - at);
        body.set(chunk.subarray(at, at + take), this.bodyFilled);
        this.bodyFilled += take;
        at += take;
        if (this.bodyFilled < body.length) return;
        this.body = null;
        this.headFilled = 0;
        onFrame({ type: this.head[4]!, payload: body });
      }
    } catch (error) {
      this.broken = true;
      this.body = null;
      throw error;
    }
  }
}
