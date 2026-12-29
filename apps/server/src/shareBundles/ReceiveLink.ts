// @effect-diagnostics nodeBuiltinImport:off -- private temporary archive for the checked desktop importer.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeTimersPromises from "node:timers/promises";
import {
  SHARE_BUNDLE_LIMITS,
  ShareBundleError,
  type ShareReceiveLinkInput,
  type ShareReceiveLinkResult,
} from "@specweave-studio/contracts";
import { parseShareLink } from "@specweave-studio/shared/shareLink";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { publicHttpsGet, TransportFailure } from "../network/publicHttpsGet.ts";
import type { BundleService } from "./BundleService.ts";

const maxArchive = SHARE_BUNDLE_LIMITS.maxBytes + 64 * 1024 ** 2;
const rangeBytes = 16 * 1024 ** 2;
// Ten minutes until the size is known, then time for that size at 512 KiB/s on top.
// A sender that trickles bytes is cut off after about two and a half hours at most.
const firstLimit = 10 * 60_000;
const slowestBytesPerMs = (512 * 1024) / 1000;
const refusal = (
  message = "Persi could not receive this share.",
  code: ShareBundleError["code"] = "failed",
) => new ShareBundleError({ message, code });
const changed = () => refusal("The share changed, start again.", "changed");
const isShareError = Schema.is(ShareBundleError);
class Busy {
  readonly seconds: number;
  constructor(seconds: number) {
    this.seconds = seconds;
  }
}
const wait = (seconds: number, signal: AbortSignal) =>
  NodeTimersPromises.setTimeout(seconds * 1000, undefined, { signal });
type Options = {
  client?: typeof publicHttpsGet;
  pause?: (seconds: number, signal: AbortSignal) => Promise<void>;
  temp?: string;
  deadline?: (milliseconds: number) => AbortSignal;
  statfs?: (path: string) => Promise<{ bavail: number; bsize: number }>;
};
/** One deadline for the whole download: passcode, DNS, retries, waits and every range. */
function timeLimit(cancelled: AbortSignal, deadline = AbortSignal.timeout) {
  const started = performance.now();
  let due = deadline(firstLimit);
  let signal = AbortSignal.any([cancelled, due]);
  return {
    get signal() {
      return signal;
    },
    get expired() {
      return due.aborted && !cancelled.aborted;
    },
    extend(size: number) {
      const left = firstLimit + size / slowestBytesPerMs - (performance.now() - started);
      due = deadline(Math.max(0, Math.ceil(left)));
      signal = AbortSignal.any([cancelled, due]);
    },
  };
}
async function retry<T>(
  work: (attempt: number) => Promise<T>,
  signal: AbortSignal,
  pause: NonNullable<Options["pause"]>,
  range: boolean,
) {
  for (let tries = 0; ; tries++) {
    signal.throwIfAborted();
    try {
      return await work(tries);
    } catch (error) {
      if (tries >= 2) {
        if (error instanceof Busy) throw refusal("This share is busy. Try again later.");
        throw error;
      }
      if (error instanceof Busy) await pause(error.seconds, signal);
      else if (!range || !(error instanceof TransportFailure)) throw error;
      else await pause(tries + 1, signal);
    }
  }
}
function retrySeconds(clock: Clock.Clock, value?: string) {
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value);
  // Date.parse also accepts decimals, signed numbers and normalized invalid dates.
  // Require a canonical IMF-fixdate including the correct weekday.
  if (!/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value))
    return undefined;
  const millis = Date.parse(value);
  if (
    !Number.isFinite(millis) ||
    DateTime.toDateUtc(DateTime.makeUnsafe(millis)).toUTCString() !== value
  )
    return undefined;
  return Math.ceil((millis - clock.currentTimeMillisUnsafe()) / 1000);
}
function busy(seconds: number): never {
  if (!Number.isFinite(seconds) || seconds > 60)
    throw refusal("This share is busy. Try again later.");
  throw new Busy(Math.max(1, seconds));
}
async function download(
  link: string,
  passcode: string | undefined,
  path: string,
  time: ReturnType<typeof timeLimit>,
  clock: Clock.Clock,
  { client = publicHttpsGet, pause = wait, statfs = NodeFSP.statfs }: Options,
) {
  const wrapper = new URL(link);
  const zip = new URL("zip", wrapper);
  let cookie: string | undefined;
  if (passcode !== undefined) {
    if (!passcode || passcode.length > 512) throw refusal("Check the passcode.", "invalid");
    const form = new URLSearchParams({ passcode }).toString();
    await retry(
      () =>
        client(wrapper, { form }, time.signal, (status, headers) => {
          // Only the explicit pre-hash refusal is safe to replay. A generic
          // gateway failure may have happened after a miss was recorded.
          if (status === 503 && headers["retry-after"] === "1") busy(1);
          if (status === 429) {
            if (headers["retry-after"] !== undefined)
              busy(retrySeconds(clock, headers["retry-after"]) ?? 15);
            throw refusal("Too many attempts. Try again later.");
          }
          if (status === 403) throw refusal("Check the passcode.", "invalid");
          const cookies = headers["set-cookie"]?.filter((value) => /^persi-share\s*=/.test(value));
          if (status !== 303 || headers.location !== link || cookies?.length !== 1) throw refusal();
          const [pair, ...attributes] = cookies[0]!.split(/;\s*/);
          if (
            !pair ||
            !/^persi-share=[1-9][0-9]{0,14}\.[a-f0-9]{64}$/.test(pair) ||
            !attributes.includes("Secure") ||
            !attributes.includes("HttpOnly") ||
            !attributes.includes("Path=" + wrapper.pathname) ||
            attributes.some((a) => /^domain\s*=/i.test(a)) ||
            attributes.filter((a) => /^path\s*=/i.test(a)).length !== 1
          )
            throw refusal();
          cookie = pair;
          return 0;
        }),
      time.signal,
      pause,
      false,
    );
  }
  const file = await NodeFSP.open(path, "wx", 0o600);
  try {
    let offset = 0,
      total: number | undefined,
      etag: string | undefined;
    for (;;) {
      const last = Math.min(offset + rangeBytes, total ?? maxArchive) - 1;
      const bytes = await retry(
        (attempt) =>
          client(
            zip,
            {
              range: "bytes=" + offset + "-" + last,
              ...(etag ? { etag } : {}),
              ...(cookie ? { cookie } : {}),
            },
            time.signal,
            (status, headers) => {
              if (status === 429) busy(retrySeconds(clock, headers["retry-after"]) ?? 15);
              if (status === 502 || status === 503 || status === 504) {
                const seconds = retrySeconds(clock, headers["retry-after"]);
                if (seconds !== undefined) busy(seconds);
                throw new TransportFailure();
              }
              if (status === 403)
                throw refusal("A copy link and its passcode may be required.", "invalid");
              if (
                etag !== undefined &&
                (status === 200 || (status === 206 && headers.etag !== etag))
              )
                throw changed();
              // On every range, so that an error or sign-in page is never saved.
              const type = headers["content-type"]?.split(";", 1)[0]!.trim().toLowerCase();
              if (type !== "application/zip") throw refusal();
              if (status !== 206 || !headers.etag || !/^"[a-f0-9]{64}"$/.test(headers.etag))
                throw refusal();
              const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(headers["content-range"] ?? "");
              if (!match) throw refusal();
              const length = Number(match[3]);
              if (length > maxArchive)
                throw refusal("The archive exceeds 4 GiB plus 64 MiB of framing.", "too_large");
              if (total !== undefined && total !== length) throw changed();
              const end = Math.min(last + 1, length);
              if (Number(match[1]) !== offset || Number(match[2]) !== end - 1 || end <= offset)
                throw refusal();
              total = length;
              etag = headers.etag;
              return end - offset;
            },
            attempt,
          ),
        time.signal,
        pause,
        true,
      );
      time.signal.throwIfAborted();
      if (!offset && total !== undefined) {
        time.extend(total);
        const space = await statfs(path);
        if (space.bavail * space.bsize < total)
          throw refusal("Not enough space to receive this share.", "quota");
      }
      await file.writeFile(bytes, { signal: time.signal });
      offset += bytes.length;
      if (offset === total) break;
      if (!bytes.length || offset >= maxArchive) throw refusal();
    }
  } finally {
    await file.close();
  }
}

export function receiveLink(
  input: ShareReceiveLinkInput,
  publish: BundleService["Service"]["importZip"],
  options: Options = {},
): Effect.Effect<ShareReceiveLinkResult, ShareBundleError> {
  return Effect.gen(function* () {
    const parsed = input.link.length <= 512 ? parseShareLink(input.link) : null;
    if (!parsed) return yield* refusal("Enter a valid HTTPS share link.", "invalid");
    const host = new URL(parsed.origin).hostname;
    if (input.step === "look") return { host };
    if (input.confirmedHost !== host)
      return yield* refusal("Confirm the share host first.", "invalid");
    const dir = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () =>
          NodeFSP.mkdtemp(NodePath.join(options.temp ?? NodeOS.tmpdir(), "persi-receive-")),
        catch: () => refusal(),
      }),
      (folder) =>
        Effect.tryPromise(() =>
          NodeFSP.rm(folder, { recursive: true, force: true, maxRetries: 3 }),
        ).pipe(Effect.catch(() => Effect.logWarning("shareBundles.receive.cleanup.failed"))),
    );
    const clock = yield* Clock.Clock;
    const path = NodePath.join(dir, "bundle.zip");
    // Await the writer's close even on interruption, before removing the directory.
    yield* Effect.callback<void, ShareBundleError>((resume, signal) => {
      const time = timeLimit(signal, options.deadline);
      const finished = download(input.link, input.passcode, path, time, clock, options).then(
        () => resume(Effect.void),
        (error: unknown) =>
          resume(
            Effect.fail(
              isShareError(error)
                ? error
                : time.expired
                  ? refusal("The download took too long. Try again later.")
                  : refusal(),
            ),
          ),
      );
      return Effect.promise(() => finished);
    });
    return yield* publish({ path }, host);
  }).pipe(Effect.scoped);
}
