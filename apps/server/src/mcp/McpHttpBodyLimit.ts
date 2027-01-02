// @effect-diagnostics nodeBuiltinImport:off -- the bounded reader resumes and destroys the Node IncomingMessage so a refused body still gets 413.
import * as NodeHttp from "node:http";

import * as NodeStream from "@effect/platform-node/NodeStream";
import * as Effect from "effect/Effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Stream from "effect/Stream";

/**
 * The most one MCP request may carry. The largest legitimate request is one
 * 2 MiB file chunk as base64 (about 2.8 MB); the ACP bridge allows the same
 * 8 MiB per MCP message (AcpMcpOverAcpBridge.ts).
 */
export const MCP_MAX_REQUEST_BYTES = 8 * 1024 * 1024;

const requestTooLarge = () =>
  HttpServerResponse.jsonUnsafe(
    {
      error: "request_too_large",
      message: `An MCP request may carry at most ${String(MCP_MAX_REQUEST_BYTES)} bytes.`,
    },
    { status: 413, headers: { "cache-control": "no-store" } },
  );

const bodyUnreadable = () =>
  HttpServerResponse.jsonUnsafe(
    { error: "invalid_request", message: "The request body could not be read." },
    { status: 400, headers: { "cache-control": "no-store" } },
  );

/**
 * Throws away the rest of a refused body. A client that is still sending
 * when the socket closes fails with a reset and never sees the 413, so the
 * server reads on without keeping anything, up to one more limit's worth;
 * past that it drops the connection.
 */
const discardRestOfBody = (source: NodeHttp.IncomingMessage) => {
  let discarded = 0;
  const onData = (chunk: Uint8Array) => {
    discarded += chunk.byteLength;
    if (discarded <= MCP_MAX_REQUEST_BYTES) return;
    source.off("data", onData);
    source.destroy();
  };
  source.on("data", onData);
  source.once("end", () => source.off("data", onData));
  source.resume();
};

/** The same request with its body already in memory, so nothing reads the socket again. */
const withBufferedBody = (
  request: HttpServerRequest.HttpServerRequest,
  body: Uint8Array<ArrayBuffer>,
): HttpServerRequest.HttpServerRequest =>
  Object.create(request, {
    arrayBuffer: { value: Effect.succeed(body.buffer) },
    // Keeps a byte order mark, as the platform's own text reader does.
    text: { value: Effect.succeed(new TextDecoder("utf-8", { ignoreBOM: true }).decode(body)) },
    stream: { value: Stream.succeed(body) },
  });

/**
 * Reads a POST body once, refusing it past the limit. The platform's capped
 * reader destroys the socket on overflow, so the client would see a reset
 * instead of the 413; this one stops keeping bytes and answers instead.
 */
export const readBoundedBody = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const source = request.source;
  const nodeSource = source instanceof NodeHttp.IncomingMessage ? source : undefined;
  const refuse = () => {
    if (nodeSource !== undefined) discardRestOfBody(nodeSource);
    return requestTooLarge();
  };
  const declared = request.headers["content-length"];
  if (declared !== undefined) {
    const length = Number(declared);
    if (!Number.isFinite(length) || length > MCP_MAX_REQUEST_BYTES) return refuse();
  }
  const body: Stream.Stream<Uint8Array, unknown> =
    nodeSource === undefined
      ? request.stream
      : NodeStream.fromReadable({ evaluate: () => nodeSource, closeOnDone: false });
  const chunks: Array<Uint8Array> = [];
  let bytes = 0;
  const read = yield* body.pipe(
    Stream.runForEachWhile((chunk) =>
      Effect.sync(() => {
        bytes += chunk.byteLength;
        if (bytes > MCP_MAX_REQUEST_BYTES) return false;
        chunks.push(chunk);
        return true;
      }),
    ),
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (bytes > MCP_MAX_REQUEST_BYTES) return refuse();
  if (!read) return bodyUnreadable();
  const joined = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return withBufferedBody(request, joined);
});
