import { describe, expect, it } from "vite-plus/test";

import {
  BROKER_FRAME,
  BROKER_MAX_PAYLOAD,
  BrokerFrameDecoder,
  BrokerLinkError,
  encodeBrokerFrame,
  encodeBrokerFrameHead,
  type BrokerDirection,
} from "./brokerFrames.ts";

const read = (direction: BrokerDirection, chunks: ReadonlyArray<Uint8Array>) => {
  const decoder = new BrokerFrameDecoder(direction);
  const frames: Array<{ type: number; payload: string }> = [];
  for (const chunk of chunks)
    decoder.push(chunk, ({ type, payload }) =>
      frames.push({ type, payload: Buffer.from(payload).toString("utf8") }),
    );
  return { frames, partial: decoder.partial };
};
const head = (length: number, type: number) => {
  const bytes = Buffer.alloc(5);
  bytes.writeUInt32BE(length, 0);
  bytes[4] = type;
  return bytes;
};

describe("broker frames (2018)", () => {
  const stream = Buffer.concat([
    encodeBrokerFrame("toBroker", BROKER_FRAME.controlOpen),
    encodeBrokerFrame("toBroker", BROKER_FRAME.control, Buffer.from('{"t":"keep"}')),
    encodeBrokerFrame("toBroker", BROKER_FRAME.controlClose),
  ]);

  it("lays a frame out as length, type, payload", () => {
    expect([...encodeBrokerFrame("toBroker", 0x02, Buffer.from("ab"))]).toEqual([
      0, 0, 0, 3, 2, 0x61, 0x62,
    ]);
    expect(encodeBrokerFrameHead("toBroker", 0x02, 2)).toEqual(Buffer.from([0, 0, 0, 3, 2]));
  });

  it("reads the same frames however the bytes are cut", () => {
    const whole = read("toBroker", [stream]);
    expect(whole.frames).toEqual([
      { type: 1, payload: "" },
      { type: 2, payload: '{"t":"keep"}' },
      { type: 3, payload: "" },
    ]);
    for (let size = 1; size < stream.length; size += 1) {
      const chunks: Array<Uint8Array> = [];
      for (let at = 0; at < stream.length; at += size) chunks.push(stream.subarray(at, at + size));
      expect(read("toBroker", chunks)).toEqual(whole);
    }
    expect(read("toBroker", [stream.subarray(0, 8)]).partial).toBe(true);
  });

  it("does not copy a frame that came whole", () => {
    const chunk = encodeBrokerFrame("toBroker", BROKER_FRAME.control, Buffer.from("line"));
    new BrokerFrameDecoder("toBroker").push(chunk, ({ payload }) => {
      expect(payload.buffer).toBe(chunk.buffer);
    });
  });

  it("refuses on the head alone: no type, an unknown one, the other direction's, too large", () => {
    for (const [direction, bytes] of [
      ["toBroker", head(0, 0x01)],
      ["toBroker", head(1, 0x7f)],
      ["toBroker", head(1, BROKER_FRAME.session)],
      ["toRules", head(1, BROKER_FRAME.capture)],
      ["toBroker", head(BROKER_MAX_PAYLOAD.toBroker + 2, BROKER_FRAME.control)],
      ["toRules", head(0xffff_ffff, BROKER_FRAME.picture)],
    ] as const)
      expect(() => read(direction, [bytes])).toThrow(BrokerLinkError);
  });

  it("takes a payload of exactly the limit and writes none over it", () => {
    const most = new Uint8Array(BROKER_MAX_PAYLOAD.toBroker);
    const frame = encodeBrokerFrame("toBroker", BROKER_FRAME.control, most);
    expect(read("toBroker", [frame]).frames).toHaveLength(1);
    const over = new Uint8Array(most.length + 1);
    expect(() => encodeBrokerFrame("toBroker", BROKER_FRAME.control, over)).toThrow(
      BrokerLinkError,
    );
  });

  it("reads nothing more after a bad frame, and keeps what came before it", () => {
    const decoder = new BrokerFrameDecoder("toBroker");
    const seen: Array<number> = [];
    const onFrame = ({ type }: { type: number }) => seen.push(type);
    expect(() => decoder.push(Buffer.concat([stream, head(1, 0x7f)]), onFrame)).toThrow();
    expect(() => decoder.push(stream, onFrame)).toThrow(BrokerLinkError);
    expect(seen).toEqual([1, 2, 3]);
  });
});
