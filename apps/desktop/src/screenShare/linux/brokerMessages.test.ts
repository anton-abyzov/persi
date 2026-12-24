import { describe, expect, it } from "vite-plus/test";

import { BROKER_FRAME, BrokerFrameDecoder, encodeBrokerFrame } from "./brokerFrames.ts";
import {
  encodeToBroker,
  encodeToRules,
  parseToBroker,
  parseToRules,
  type ToBrokerMessage,
  type ToRulesMessage,
} from "./brokerMessages.ts";

const capture = {
  id: 1,
  display: "card1-DP-1",
  maxEdge: 1920,
  quality: 60,
  previousDigest: null,
  want: "desktop",
} as const;
const ask = { id: 2, action: "unlock", device: "Laptop", shortId: "Q4MX" } as const;
const display = {
  id: "card1-DP-1",
  label: "Display",
  primary: true,
  x: 0,
  y: 0,
  width: 1920,
  height: 1080,
  scale: 2,
};
const session = { generation: 4, session: "user", locked: null, armed: false } as const;
const header = {
  id: 1,
  kind: "frame",
  generation: 4,
  width: 1920,
  height: 1080,
  digest: "ab12",
  nonBlack: true,
  grabMs: 1.5,
  encodeMs: 3,
  quality: 60,
} as const;
const hello = { v: 1, uid: 1000, user: "alex", hostname: "desk" } as const;

const frameOf = (type: number, value: unknown) => ({
  type,
  payload: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)),
});
const picture = (value: unknown, jpeg: Uint8Array, length?: number) => {
  const json = Buffer.from(JSON.stringify(value));
  const size = Buffer.alloc(2);
  size.writeUInt16BE(length ?? json.length);
  return { type: BROKER_FRAME.picture, payload: Buffer.concat([size, json, jpeg]) };
};

describe("broker messages (2018)", () => {
  it("carries every message of the table, both ways", () => {
    const line = Buffer.from('{"t":"keep"}');
    const toBroker: ReadonlyArray<ToBrokerMessage> = [
      { t: "control_open" },
      { t: "control", line },
      { t: "control_close" },
      { t: "capture", ...capture },
      { t: "awake", on: true },
      { t: "ask", ...ask },
      { t: "ask", ...ask, action: "view", once: true },
      { t: "ask_cancel", id: 2 },
      { t: "hosting_off" },
      { t: "desktop_message", conn: 3, data: { t: "stop" } },
      { t: "desktop_closed", conn: 3 },
    ];
    const toRules: ReadonlyArray<ToRulesMessage> = [
      { t: "hello", ...hello },
      { t: "session", ...session },
      { t: "displays", displays: [display], reason: null },
      { t: "displays", displays: [], reason: "no_display" },
      { t: "control", line },
      { t: "control_ended", code: 0 },
      { t: "picture", header, jpeg: Buffer.from([0xff, 0xd8]) },
      { t: "desktop_opened", conn: 3, role: "windows" },
      { t: "desktop_message", conn: 3, data: { t: "stop" } },
      { t: "desktop_closed", conn: 3 },
      { t: "ask_answer", id: 2, result: "silent" },
    ];
    const heard: Array<unknown> = [];
    new BrokerFrameDecoder("toBroker").push(Buffer.concat(toBroker.map(encodeToBroker)), (frame) =>
      heard.push(parseToBroker(frame)),
    );
    expect(heard).toEqual(toBroker);
    heard.length = 0;
    new BrokerFrameDecoder("toRules").push(Buffer.concat(toRules.map(encodeToRules)), (frame) =>
      heard.push(parseToRules(frame)),
    );
    expect(heard).toEqual(toRules);
  });

  it("says for a view, and only there, whether it is this once", () => {
    const asked = (fields: object) =>
      parseToBroker({
        type: BROKER_FRAME.ask,
        payload: Buffer.from(JSON.stringify({ ...ask, ...fields }), "utf8"),
      });
    expect(asked({ action: "view" })).toBeNull();
    expect(asked({ action: "view", once: "true" })).toBeNull();
    expect(asked({ action: "control", once: false })).toBeNull();
    expect(asked({ action: "view", once: false })).toMatchObject({ once: false });
  });

  it("puts nothing but the fields of the contract in a frame", () => {
    const payload = encodeToBroker({ t: "ask", ...ask }).subarray(5);
    expect(JSON.parse(payload.toString("utf8"))).toEqual(ask);
  });

  it("refuses a picture beside a refusal, and one cut short or without a body", () => {
    const jpeg = Buffer.from([0xff, 0xd8]);
    const none = new Uint8Array(0);
    const refused = { id: 1, kind: "refused", generation: 4 };
    expect(parseToRules(picture(refused, none))).toMatchObject({ header: refused });
    expect(parseToRules(picture(refused, jpeg))).toBeNull();
    expect(parseToRules(picture({ ...refused, kind: "same" }, jpeg))).toBeNull();
    expect(parseToRules(picture(header, none))).toBeNull();
    expect(parseToRules(picture(header, jpeg, 5000))).toBeNull();
    expect(parseToRules(picture({ ...header, width: 0 }, jpeg))).toBeNull();
    expect(parseToRules(picture({ ...header, generation: "4" }, jpeg))).toBeNull();
    expect(parseToRules({ type: BROKER_FRAME.picture, payload: Buffer.from([0]) })).toBeNull();
  });

  it("refuses a session it cannot be sure of", () => {
    const type = BROKER_FRAME.session;
    expect(parseToRules(frameOf(type, session))).not.toBeNull();
    for (const bad of [
      { ...session, session: "root" },
      { ...session, locked: undefined },
      { ...session, locked: 0 },
      { ...session, generation: 1.5 },
      { ...session, armed: null },
      [session],
      "{",
      "",
    ])
      expect(parseToRules(frameOf(type, bad))).toBeNull();
    const badUtf8 = Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]);
    expect(parseToRules({ type, payload: badUtf8 })).toBeNull();
  });

  it("refuses values out of their lists and bounds", () => {
    const rules = (type: number, value: unknown) => parseToRules(frameOf(type, value));
    const broker = (type: number, value: unknown) => parseToBroker(frameOf(type, value));
    expect(rules(BROKER_FRAME.hello, { ...hello, uid: 0 })).toBeNull();
    expect(rules(BROKER_FRAME.askAnswer, { id: 2, result: "yes" })).toBeNull();
    expect(rules(BROKER_FRAME.desktopOpened, { conn: 1, role: "root" })).toBeNull();
    expect(rules(BROKER_FRAME.controlEnded, { code: -1 })).toBeNull();
    for (const displays of [
      [display, display],
      [{ ...display, width: 0 }],
      [{ ...display, id: "x".repeat(65) }],
      Array.from({ length: 17 }, (_, index) => ({ ...display, id: String(index) })),
    ])
      expect(rules(BROKER_FRAME.displays, { displays, reason: null })).toBeNull();
    expect(broker(BROKER_FRAME.capture, { ...capture, want: "any" })).toBeNull();
    expect(broker(BROKER_FRAME.capture, { ...capture, previousDigest: undefined })).toBeNull();
    expect(broker(BROKER_FRAME.capture, { ...capture, quality: 101 })).toBeNull();
    expect(broker(BROKER_FRAME.ask, { ...ask, action: "enable" })).toBeNull();
    expect(broker(BROKER_FRAME.ask, { ...ask, device: "x".repeat(201) })).toBeNull();
    expect(broker(BROKER_FRAME.desktopMessage, { conn: 1, data: "{}" })).toBeNull();
    expect(broker(BROKER_FRAME.controlOpen, "{}")).toBeNull();
  });

  it("never reads two control lines out of one frame", () => {
    const two = Buffer.from('{"t":"keep"}\n{"t":"unlock"}');
    expect(parseToBroker({ type: BROKER_FRAME.control, payload: two })).toBeNull();
    expect(parseToBroker({ type: BROKER_FRAME.control, payload: Buffer.alloc(0) })).toBeNull();
  });

  it("reads no message of the other direction", () => {
    const awake = encodeBrokerFrame("toBroker", BROKER_FRAME.awake).subarray(5);
    expect(parseToRules({ type: BROKER_FRAME.awake, payload: awake })).toBeNull();
    expect(parseToBroker(frameOf(BROKER_FRAME.session, session))).toBeNull();
  });
});
