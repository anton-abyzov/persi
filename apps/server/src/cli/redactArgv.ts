/**
 * Hides secret-looking values in a command line before `checks run` writes it
 * to a receipt or the heavy-check lock, or prints it in a status line.
 *
 * Replaced with `[redacted]`:
 * - the value of `NAME=value` when NAME contains TOKEN, KEY, SECRET,
 *   PASSWORD, PASSWD, AUTH or CREDENTIAL, as an argument of its own, inside
 *   one (`bash -c "GITHUB_TOKEN=... pnpm test"`) or in a URL query;
 * - the argument after a flag such as `--token`, `--password` or `--api-key`,
 *   camelCase ones (`--accessToken`, `--apiKey`) included, and ones with the
 *   word in the middle (`--token-value`), but not `--no-auth`;
 * - the value of a header (`-H "X-Api-Key: value"`) or JSON field
 *   (`{"token":"value"}`) with such a name, and of a bare `password: value`;
 * - any token that starts with a known secret prefix (`ghp_`, `gho_`, `ghs_`,
 *   `github_pat_`, `sk-`, `xoxb-`, `AIza` and a few relatives);
 * - the user and password of a URL (`https://user:pass@host`).
 *
 * A value ends where the shell would end it, so its quotes, escapes and
 * `$(...)` never leave a tail behind. Every pass reads the text once.
 *
 * It over-redacts rather than misses: `AUTHOR=x` loses its value too.
 */
export const REDACTED = "[redacted]";

const SECRET_NAME = /token|key|secret|passw(?:or)?d|auth|credential/i;

/** The words that make a flag or a bare `name: value` secret. */
const STRONG_WORDS = new Set(["token", "password", "passwd", "secret", "key", "apikey"]);
const LAST_WORDS = new Set([...STRONG_WORDS, "auth", "authorization", "credential", "credentials"]);

/** `--accessToken` and `X-Access-Token` read as `access`, `token`. */
const words = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .split(/[-_.]+/)
    .filter((word) => word.length > 0);

/** A flag whose next argument is the secret; `--no-auth` and `--skip-...` take none. */
function isSecretFlag(flag: string): boolean {
  if (!/^-{1,2}[A-Za-z0-9]/.test(flag) || /[^A-Za-z0-9_-]/.test(flag)) return false;
  const parts = words(flag);
  if (parts[0] === "no" || parts[0] === "skip") return false;
  return LAST_WORDS.has(parts.at(-1)!) || parts.some((part) => STRONG_WORDS.has(part));
}

/** `X-Api-Key`, `password`, but not `auth: rejects expired`, a test title. */
const isSecretLabel = (name: string) => {
  const last = words(name).at(-1) ?? "";
  return last !== "auth" && LAST_WORDS.has(last);
};

/** The end of the quote that opens at `open`, or null when it never closes. */
function quoteEnd(text: string, open: number): number | null {
  const quote = text[open]!;
  for (let at = open + 1; at < text.length; at += 1) {
    if (text[at] === "\\" && quote !== "'") at += 1;
    else if (text[at] === quote) return at + 1;
  }
  return null;
}

/** The end of `$(...)` whose `(` is at `open`: nested ones count, unclosed runs to the end. */
function parenEnd(text: string, open: number): number {
  let depth = 0;
  for (let at = open; at < text.length; at += 1) {
    const char = text[at];
    if (char === "\\") at += 1;
    else if (char === '"' || char === "'") at = (quoteEnd(text, at) ?? at + 1) - 1;
    else if (char === "(") depth += 1;
    else if (char === ")" && --depth === 0) return at + 1;
  }
  return text.length;
}

/**
 * For places asked in rising order: where the quoted part around each one
 * closes, or the text's end when it is in none. Reads the text once.
 */
function outerQuoteEnds(text: string): (place: number) => number {
  let at = 0;
  let close = -1;
  return (place) => {
    while (at < place) {
      if (text[at] === "\\") at += 2;
      else if (text[at] === '"' || text[at] === "'") {
        const end = quoteEnd(text, at);
        // A stray apostrophe: nothing after it can be told, so nothing is a close.
        at = end ?? Infinity;
        close = end === null ? -1 : end - 1;
      } else at += 1;
    }
    return close >= place ? close : text.length;
  };
}

/**
 * Where the shell word that starts at `start` ends, `limit` at the latest: the
 * close of the quoted part it stands in. An escaped quote opens a quoted part
 * too (a script inside a script). One that does not close in time is a letter.
 */
function wordEnd(text: string, start: number, limit: number): number {
  // An empty quoted value, or a stray apostrophe before it: hide what follows.
  const last = limit === start ? text.length : limit;
  let at = start;
  while (at < last) {
    const char = text[at]!;
    if (/[\s;&|]/.test(char)) return at;
    if (char === '"' || char === "'" || char === "`") {
      const end = quoteEnd(text, at);
      if (end !== null && end <= last) at = end;
      else if (at === start && last === text.length) return last;
      else at += 1;
    } else if (char === "$" && text[at + 1] === "(") at = parenEnd(text, at + 1);
    else if (char === "\\" && text[at + 1] === '"') {
      const end = text.indexOf('\\"', at + 2);
      at = end === -1 ? at + 2 : end + 2;
    } else at += char === "\\" ? 2 : 1;
  }
  return Math.min(at, last);
}

/**
 * The end of a JSON string opened by `depth` backslashes and the quote at
 * `quote`: the next quote with that many, whatever is escaped inside it.
 */
function jsonStringEnd(text: string, quote: number, depth: number): number {
  let slashes = 0;
  for (let at = quote + 1; at < text.length; at += 1) {
    if (text[at] === "\\") slashes += 1;
    else if (text[at] === '"' && slashes % (2 * depth + 2) === depth) return at + 1;
    else slashes = 0;
  }
  return text.length;
}

/** The end of a JSON value: a string, an array or object, or a bare word. */
function jsonValueEnd(text: string, start: number): number {
  let nested = 0;
  let slashes = 0;
  for (let at = start; at < text.length; at += 1) {
    const char = text[at]!;
    if (char === "\\") {
      slashes += 1;
      continue;
    }
    if (char === '"') {
      // Closes the string around the field, as in `"{token: x}"`.
      if (nested === 0 && at - slashes > start) return at - slashes;
      at = jsonStringEnd(text, at, slashes) - 1;
      if (nested === 0) return at + 1;
    } else if (char === "[" || char === "{") nested += 1;
    else if (char === "]" || char === "}") {
      if (nested === 0) return at;
      nested -= 1;
      if (nested === 0) return at + 1;
    } else if (nested === 0 && /[\s,]/.test(char)) return at;
    slashes = 0;
  }
  return text.length;
}

/** Replaces the value after each match of `head`; `end` is null for one that is no secret. */
function redactAfter(
  text: string,
  head: RegExp,
  end: (match: RegExpExecArray, valueStart: number, quoteClose: () => number) => number | null,
): string {
  const quoteClose = outerQuoteEnds(text);
  let shown = "";
  let from = 0;
  head.lastIndex = 0;
  for (let match = head.exec(text); match !== null; match = head.exec(text)) {
    const start = match.index + match[0].length;
    // Hidden by an earlier pass or an earlier write: nothing more to hide.
    if (text.startsWith(REDACTED, start)) continue;
    const stop = end(match, start, () => quoteClose(start));
    if (stop === null || stop <= start) continue;
    shown += `${text.slice(from, start)}${REDACTED}`;
    from = stop;
    head.lastIndex = stop;
  }
  return shown + text.slice(from);
}

const SECRET_PREFIX =
  /(?<![A-Za-z0-9_-])(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|sk-[A-Za-z0-9_-]{8,}|xox[abeoprs]-[A-Za-z0-9-]{8,}|AIza[A-Za-z0-9_-]{8,})/g;

const URL_CREDENTIALS = /(:\/\/)[^/\s:@]+:[^/\s@]+@/g;

/** `NAME=`; group 1 is NAME. */
const ASSIGNMENT = /(?<![A-Za-z0-9_.-])(-{0,2}[A-Za-z_][A-Za-z0-9_.-]*)=/g;
/** `"name":` in JSON, its quotes escaped or not; group 1 is the name. */
const JSON_FIELD = /"([A-Za-z_][A-Za-z0-9_.-]*)\\*"\s*:\s*/g;
const SCHEME = String.raw`(?:(?:Bearer|Basic|Digest|Token)[ \t]+)?`;
/** `-H "Name: `, `-HName:` or `--header=Name:`; group 1 is the quote, group 2 the name. */
const HEADER = new RegExp(
  String.raw`(?<!\S)(?:-H|--header)[ \t=]*(\\?["']|)([A-Za-z_][A-Za-z0-9_.-]*):[ \t]*${SCHEME}`,
  "gi",
);
/** A bare `Name: `; group 1 is the name. */
const BARE_FIELD = new RegExp(
  String.raw`(?<![A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]*):[ \t]+${SCHEME}`,
  "gi",
);
/** `--flag ` before its value; group 1 is the flag. */
const FLAG = /(?<!\S)(-{1,2}[A-Za-z][A-Za-z0-9_-]*)\s+(?!-)/g;

/** Redacts the secrets inside one argument or command text. */
export function redactCommandText(text: string): string {
  let shown = text.replace(URL_CREDENTIALS, `$1${REDACTED}@`);
  // Headers and JSON first: their quotes say exactly where a value ends.
  shown = redactAfter(shown, JSON_FIELD, (match, start) =>
    SECRET_NAME.test(match[1]!) ? jsonValueEnd(shown, start) : null,
  );
  shown = redactAfter(shown, HEADER, (match, start, quoteClose) => {
    if (!SECRET_NAME.test(match[2]!)) return null;
    const quote = match[1]!;
    if (quote === "") return wordEnd(shown, start, quoteClose());
    // The quote is already open: the value runs to its close, which stays.
    if (quote.length === 2) {
      const close = shown.indexOf(quote, start);
      return close === -1 ? shown.length : close;
    }
    for (let at = start; at < shown.length; at += 1) {
      if (shown[at] === "\\" && quote !== "'") at += 1;
      else if (shown[at] === quote) return at;
    }
    return shown.length;
  });
  shown = redactAfter(shown, BARE_FIELD, (match, start, quoteClose) =>
    isSecretLabel(match[1]!) ? wordEnd(shown, start, quoteClose()) : null,
  );
  shown = redactAfter(shown, ASSIGNMENT, (match, start, quoteClose) =>
    SECRET_NAME.test(match[1]!) ? wordEnd(shown, start, quoteClose()) : null,
  );
  shown = redactAfter(shown, FLAG, (match, start, quoteClose) =>
    isSecretFlag(match[1]!) ? wordEnd(shown, start, quoteClose()) : null,
  );
  return shown.replace(SECRET_PREFIX, REDACTED);
}

/** A whole argument that is `NAME=value`; group 1 is NAME. */
const WHOLE_ASSIGNMENT = /^(-{0,2}[A-Za-z_][A-Za-z0-9_.-]*)=/;

/** `Name: value` as a whole argument, `-H` or `--header=` in front or not; group 2 is the name. */
const WHOLE_HEADER = new RegExp(
  String.raw`^(-H[ \t]*|--header=)?([A-Za-z_][A-Za-z0-9_.-]*):[ \t]*${SCHEME}`,
  "i",
);
const HEADER_FLAG = /^(?:-H|--header)$/;

/** `-c`, `-lc`, `-ec`: the next argument is shell text (`bash -c "TOKEN=x pnpm test"`). */
const SHELL_TEXT_FLAG = /^-[A-Za-z]*c$/;

/**
 * Redacts every argument; a secret flag's own value is the next argument.
 * An argument that is itself `SECRET_NAME=value` or a secret header loses its
 * whole value: in argv, spaces, quotes, `;`, `&` and `|` are part of the value,
 * not shell syntax, so the shell-text rules would leave its tail behind.
 * The script after `-c` is shell text and keeps the rest of its command.
 */
export function redactArgv(argv: ReadonlyArray<string>): Array<string> {
  return argv.map((arg, index) => {
    const previous = index > 0 ? argv[index - 1]! : "";
    if (isSecretFlag(previous) && !arg.startsWith("-")) return REDACTED;
    const header = WHOLE_HEADER.exec(arg);
    if (
      header !== null &&
      (header[1] !== undefined || HEADER_FLAG.test(previous)) &&
      SECRET_NAME.test(header[2]!)
    )
      return `${header[0]}${REDACTED}`;
    const assignment = WHOLE_ASSIGNMENT.exec(arg);
    if (assignment !== null && !SHELL_TEXT_FLAG.test(previous) && SECRET_NAME.test(assignment[1]!))
      return `${assignment[1]}=${REDACTED}`;
    return redactCommandText(arg);
  });
}
