/**
 * The rules' end of the link to the native broker (2018): the one owner of
 * the inherited socket. Anything outside the protocol, or an end of the
 * stream, loses the link for good; the process then ends, and the broker lets
 * go of all input and locks by itself.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off -- one byte stream handed in, outside any Effect.
import type * as NodeStream from "node:stream";

import { BrokerFrameDecoder, BrokerLinkError } from "./brokerFrames.ts";
import {
  encodeToBroker,
  parseToRules,
  type ToBrokerMessage,
  type ToRulesMessage,
} from "./brokerMessages.ts";

export type BrokerHello = Extract<ToRulesMessage, { t: "hello" }>;

export interface BrokerLinkHandlers {
  /** The first message, once. */
  readonly hello: (hello: BrokerHello) => void;
  /** Every later one, in order. */
  readonly message: (message: ToRulesMessage) => void;
  /** Called once. `why` never holds a payload. */
  readonly lost: (why: string) => void;
}

export class BrokerLink {
  private readonly stream: NodeStream.Duplex;
  private readonly handlers: BrokerLinkHandlers;
  private greeted = false;
  private over = false;

  constructor(stream: NodeStream.Duplex, handlers: BrokerLinkHandlers) {
    this.stream = stream;
    this.handlers = handlers;
    const decoder = new BrokerFrameDecoder("toRules");
    stream.on("data", (chunk: Buffer) => {
      if (this.over) return;
      try {
        decoder.push(chunk, (frame) => {
          if (this.over) return;
          const message = parseToRules(frame);
          if (message === null) throw new BrokerLinkError("a message that does not read");
          if ((message.t === "hello") === this.greeted)
            throw new BrokerLinkError("hello out of place");
          this.greeted = true;
          if (message.t === "hello") this.handlers.hello(message);
          else this.handlers.message(message);
        });
      } catch (error) {
        // Only this link's own errors have words that are safe to log.
        this.fail(error instanceof BrokerLinkError ? error.message : "a message was not handled");
      }
    });
    stream.on("end", () => this.fail(decoder.partial ? "cut short" : "closed"));
    stream.on("close", () => this.fail("closed"));
    stream.on("error", () => this.fail("broken"));
  }

  get lost(): boolean {
    return this.over;
  }

  /** `flushed` runs once the bytes left this process, or were dropped because the link is lost. */
  send(message: ToBrokerMessage, flushed?: () => void): void {
    if (this.over) return flushed?.();
    const frame = encodeToBroker(message);
    this.stream.write(frame, () => {
      // A control line can hold a password.
      if (message.t === "control") frame.fill(0);
      flushed?.();
    });
  }

  fail(why: string): void {
    if (this.over) return;
    this.over = true;
    this.stream.destroy();
    this.handlers.lost(why);
  }
}
