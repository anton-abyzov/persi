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
 * - the value of a header (`-H "X-Api-Key: value"`, `Cookie` too) or JSON field
 *   (`{"token":"value"}`) with such a name, and of a bare `password: value`;
 * - any token that starts with a known secret prefix (`ghp_`, `gho_`, `ghs_`,
 *   `github_pat_`, `sk-`, `xoxb-`, `AIza` and a few relatives);
 * - the user and password of a URL (`https://user:pass@host`), and the
 *   password in `-u name:password`.
 *
 * A value ends where the shell would end it, so its quotes, escapes and
 * `$(...)` never leave a tail behind. Every rule reads the original text and
 * what they hide is joined, so one rule never hides the name another needs.
 * The time taken grows with the length of the text, not faster.
 *
 * It over-redacts rather than misses: `AUTHOR=x` loses its value too.
 */
export const REDACTED = "[redacted]";

const SECRET_NAME = /token|key|secret|passw(?:or)?d|auth|credential/i;
const isSecretHeader = (name: string) => SECRET_NAME.test(name) || /^(?:set-)?cookie$/i.test(name);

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

/**
 * What reads as the next flag after a secret one, so the secret flag took no
 * value: `-v`, `--`, `--verbose`, `--maxWorkers=2`. Any other text with a `-`
 * in front, such as `-s3cret`, is the value.
 */
const NEXT_FLAG = String.raw`(?:-[A-Za-z-]?|--[a-z]+(?:[A-Z][a-z]+)*(?:-[a-z]+)*(?:=\S*)?)(?![^\s"'])`;
const IS_NEXT_FLAG = new RegExp(`^${NEXT_FLAG}`);

/** `X-Api-Key`, `password`, but not `auth: rejects expired`, a test title. */
const isSecretLabel = (name: string) => {
  const last = words(name).at(-1) ?? "";
  return last !== "auth" && LAST_WORDS.has(last);
};

/** The end of the quote that opens at `open`, or null when it does not close before `limit`. */
function quoteEnd(text: string, open: number, limit: number, from = open + 1): number | null {
  const quote = text[open]!;
  for (let at = from; at < limit; at += 1) {
    if (text[at] === "\\" && quote !== "'") at += 1;
    else if (text[at] === quote) return at + 1;
  }
  return null;
}

/** The end of the `\"...\"` that opens at `open`, or null when it does not close before `limit`. */
function escapedQuoteEnd(text: string, open: number, limit: number): number | null {
  for (let at = open + 2; at + 1 < limit; at += 1)
    if (text[at] === "\\") {
      if (text[at + 1] === '"') return at + 2;
      at += 1;
    }
  return null;
}

/** The end of the quoted part that opens at `at`, null for one that never closes, else undefined. */
function quotedPartEnd(text: string, at: number, limit: number): number | null | undefined {
  const char = text[at];
  if (char === '"' || char === "'") return quoteEnd(text, at, limit);
  if (char === "\\" && text[at + 1] === '"') return escapedQuoteEnd(text, at, limit);
  return undefined;
}

/**
 * The end of `$(...)` whose `(` is at `open`, asked in rising order: nested ones
 * count, unclosed runs to the end. One inside the last one shares its end.
 */
function parenEnds(text: string): (open: number) => number {
  let last = 0;
  return (open) => {
    if (open < last) return last;
    let depth = 0;
    let at = open;
    for (; at < text.length; at += 1) {
      const char = text[at];
      const quoted = quotedPartEnd(text, at, text.length);
      if (quoted) at = quoted - 1;
      else if (char === "\\") at += 1;
      else if (char === "(") depth += 1;
      else if (char === ")" && --depth === 0) break;
    }
    last = Math.min(at + 1, text.length);
    return last;
  };
}

/** `don't`, `it's`: an apostrophe, not a quote. */
const isApostrophe = (text: string, at: number) =>
  text[at] === "'" &&
  /[A-Za-z]/.test(text[at - 1] ?? "") &&
  /^(?:t|s|m|d|re|ve|ll)(?![A-Za-z0-9'])/.test(text.slice(at + 1, at + 4));

/**
 * For places asked in rising order: where the innermost quoted part around each
 * one closes, or `to` when it is in none. A quoted part is read again for the
 * quotes inside it, as in `'{"a":"b"}'`, three levels deep.
 */
function innerQuoteCloses(text: string, from = 0, to = text.length, depth = 0) {
  let at = from;
  let inside: { close: number; closes: (place: number) => number } | null = null;
  return (place: number): number => {
    while (at < place) {
      const end = isApostrophe(text, at) ? null : quotedPartEnd(text, at, to);
      // At the top `\"` is a letter; inside quotes it opens a part.
      const width = text[at] === "\\" ? 2 : 1;
      if (end && !(depth === 0 && width === 2)) {
        const close = end - width;
        inside = {
          close,
          closes: depth < 2 ? innerQuoteCloses(text, at + width, close, depth + 1) : () => close,
        };
        at = end;
      } else at += width;
    }
    return inside !== null && place <= inside.close ? inside.closes(place) : to;
  };
}

/** After the quote that closes an argument comes a space, an operator or another close. */
const AFTER_CLOSE = /^\\?["'](?:$|[\s;&|)\]},:"'\\])/;

/**
 * Where the shell word that starts at each place ends, asked in rising order:
 * the close of the quoted part it stands in at the latest. A quote that does
 * not close in time is a letter. A word met again keeps the end it had.
 */
function wordEnds(text: string): (start: number) => number {
  const quoteClose = innerQuoteCloses(text);
  const parenEnd = parenEnds(text);
  /** `"$(echo "a b")"`: the quotes inside `$(...)` do not close the one around it. */
  const partEnd = (at: number, last: number): number | null | undefined => {
    const end = text[at] === "`" ? quoteEnd(text, at, last) : quotedPartEnd(text, at, last);
    if (!end || text[at] !== '"') return end;
    const nested = text.slice(at, end).indexOf("$(");
    const after = nested === -1 ? 0 : parenEnd(at + nested + 1);
    return after > end ? (quoteEnd(text, at, text.length, after) ?? text.length) : end;
  };
  const known = new Map<number, { last: number; end: number }>();
  return (start) => {
    let last = quoteClose(start);
    if (last === start && start < text.length) {
      // `"API_KEY="` is empty. Else a stray quote came before: this one opens.
      if (AFTER_CLOSE.test(text.slice(start, start + 3))) return start;
      last = text.length;
    }
    const passed: Array<number> = [];
    let end: number | null = null;
    for (let at = start; end === null;) {
      // Quotes inside `$(...)` start anew, so it may have run past `last`.
      const before = known.get(at);
      const char = text[at]!;
      if (before?.last === last) end = before.end;
      else if (at >= last || /[\s;&|]/.test(char)) end = at;
      else {
        passed.push(at);
        const quoted = partEnd(at, last);
        if (quoted) at = quoted;
        else if (quoted === null && char !== "\\" && at === start && last === text.length)
          end = last;
        else if (char === "$" && text[at + 1] === "(") {
          at = parenEnd(at + 1);
        } else at += char === "\\" ? 2 : 1;
      }
    }
    for (const at of passed) known.set(at, { last, end });
    return end;
  };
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

type Hidden = { start: number; stop: number };

/** What to hide after each match of `head`; `end` is null for one that is no secret. */
function valuesAfter(
  text: string,
  head: RegExp,
  end: (match: RegExpExecArray, valueStart: number) => number | null,
): Array<Hidden> {
  const hidden: Array<Hidden> = [];
  for (const match of text.matchAll(head)) {
    const start = match.index + match[0].length;
    const stop = end(match, start);
    if (stop !== null && stop > start) hidden.push({ start, stop });
  }
  return hidden;
}

/** For values that hold whole nested ones: a match inside the last value adds nothing. */
function outermost(end: (match: RegExpExecArray, valueStart: number) => number | null) {
  let last = 0;
  return (match: RegExpExecArray, start: number) => {
    if (start < last) return null;
    const stop = end(match, start);
    last = stop ?? last;
    return stop;
  };
}

/** Writes `[redacted]` over the hidden parts; parts that overlap become one. */
function hide(text: string, hidden: ReadonlyArray<Hidden>): string {
  let shown = "";
  let from = 0;
  for (const { start, stop } of hidden.toSorted((a, b) => a.start - b.start)) {
    if (start >= from) shown += `${text.slice(from, start)}${REDACTED}`;
    from = Math.max(from, stop);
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
  String.raw`(?<![^\s"'])(?:-H|--header)[ \t=]*(\\?["']|)([A-Za-z_][A-Za-z0-9_.-]*):[ \t]*${SCHEME}`,
  "gi",
);
/** A bare `Name: `; group 1 is the name. */
const BARE_FIELD = new RegExp(
  String.raw`(?<![A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]*):[ \t]+${SCHEME}`,
  "gi",
);
/** `--flag ` before its value, on the next line after a `\` or not; group 1 is the flag. */
const FLAG = new RegExp(
  String.raw`(?<![^\s"'])(-{1,2}[A-Za-z][A-Za-z0-9_-]*)(?:\s|\\\r?\n)+(?!${NEXT_FLAG})`,
  "g",
);
/** `-u name:` or `--user=name:` before its password; not `-u 1000:1000`, a user and group. */
const USER_FLAG =
  /(?<=(?<![^\s"'])(?:-u|--user)[ \t=]{0,8}\\?["']?)(?!\d+:\d+(?![^\s"']))[^\s:"'/\\]*:(?![\s/])/g;

/** The script in `bash -c "TOKEN=x pnpm test"`, whose first word ends at a space. */
const SCRIPT_BEFORE = /(?:^|\s)-[A-Za-z]{0,8}c\s+$/;

/** Where the quote closes that opens right before the match, as in `-e "NAME=a b"`; else 0. */
function quotedArgumentEnds(text: string): (match: RegExpExecArray, start: number) => number {
  const quoteClose = innerQuoteCloses(text);
  return ({ index }, start) => {
    if (!/["']/.test(text[index - 1] ?? "")) return 0;
    const open = index - (text[index - 2] === "\\" ? 2 : 1);
    if (SCRIPT_BEFORE.test(text.slice(Math.max(0, open - 16), open))) return 0;
    const close = quoteClose(start);
    return close < text.length ? close : 0;
  };
}

/** Redacts the secrets inside one argument or command text. */
export function redactCommandText(text: string): string {
  const shown = text.replace(URL_CREDENTIALS, `$1${REDACTED}@`);
  const wordsAfter = (head: RegExp, isSecret: (name: string) => boolean) => {
    const wordEnd = wordEnds(shown);
    const argumentEnd = quotedArgumentEnds(shown);
    return valuesAfter(shown, head, (match, start) =>
      isSecret(match[1]!) ? Math.max(wordEnd(start), argumentEnd(match, start)) : null,
    );
  };
  const headerWordEnd = wordEnds(shown);
  const hidden = [
    ...valuesAfter(
      shown,
      JSON_FIELD,
      outermost((match, start) =>
        SECRET_NAME.test(match[1]!) ? jsonValueEnd(shown, start) : null,
      ),
    ),
    ...valuesAfter(
      shown,
      HEADER,
      outermost((match, start) => {
        if (!isSecretHeader(match[2]!)) return null;
        const quote = match[1]!;
        if (quote === "") return headerWordEnd(start);
        // The quote is already open: the value runs to its close, which stays.
        const open = match.index + match[0].indexOf(quote);
        const end = quotedPartEnd(shown, open, shown.length) ?? null;
        return end === null ? shown.length : end - quote.length;
      }),
    ),
    ...wordsAfter(BARE_FIELD, isSecretLabel),
    ...wordsAfter(ASSIGNMENT, (name) => SECRET_NAME.test(name)),
    ...wordsAfter(FLAG, isSecretFlag),
    ...wordsAfter(USER_FLAG, () => true),
  ];
  return hide(shown, hidden).replace(SECRET_PREFIX, REDACTED);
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
    if (isSecretFlag(previous) && !IS_NEXT_FLAG.test(arg)) return REDACTED;
    const user = /^(?:-u|--user)$/.test(previous) ? /^([^\s:/]*:)(?!\d+$)./.exec(arg) : null;
    if (user !== null) return `${user[1]}${REDACTED}`;
    const header = WHOLE_HEADER.exec(arg);
    if (
      header !== null &&
      (header[1] !== undefined || HEADER_FLAG.test(previous)) &&
      isSecretHeader(header[2]!)
    )
      return `${header[0]}${REDACTED}`;
    const assignment = WHOLE_ASSIGNMENT.exec(arg);
    if (assignment !== null && !SHELL_TEXT_FLAG.test(previous) && SECRET_NAME.test(assignment[1]!))
      return `${assignment[1]}=${REDACTED}`;
    return redactCommandText(arg);
  });
}
