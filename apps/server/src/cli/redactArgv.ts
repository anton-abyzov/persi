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
 *   word in the middle (`--token-value`), but not `--no-auth`. It is hidden
 *   also when it looks like a flag, since many tools take `--token --x` as is;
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

/** The first of the rising `places` that is `from` or later. */
function firstFrom(places: ReadonlyArray<number>, from: number): number | undefined {
  let low = 0;
  for (let high = places.length; low < high;) {
    const middle = (low + high) >> 1;
    if (places[middle]! >= from) high = middle;
    else low = middle + 1;
  }
  return places[low];
}

/** Where `\"` can close in the last text asked for: found once, since a text is asked often. */
let escapedCloses: { text: string; ends: Array<number> } = { text: "", ends: [] };

/**
 * The end of the `\"...\"` that opens at `open`, or null when it does not close
 * before `limit`. In `\"a\\\"b\"` the middle quote is escaped once more.
 */
function escapedQuoteEnd(text: string, open: number, limit: number): number | null {
  if (escapedCloses.text !== text) {
    const ends = [...text.matchAll(/(?<!\\)(\\+)"/g)]
      .filter((run) => run[1]!.length % 4 === 1)
      .map((run) => run.index + run[0].length);
    escapedCloses = { text, ends };
  }
  const { ends } = escapedCloses;
  const end = firstFrom(ends, open + 3);
  return end !== undefined && end <= limit ? end : null;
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

/**
 * The end of the quoted part at `at`, as `quotedPartEnd` says, backquotes too.
 * In `"$(echo "a b")"` the quotes inside `$(...)` do not close the one around it.
 */
function partEnds(text: string, parenEnd: (open: number) => number) {
  /** `slashes`: how many stand before the closing quote, 0 or 1. */
  const closeAfterParens = (slashes: number) => {
    /** Where the outer quote closes after a `$(...)` that ends at the key. */
    const closes = new Map<number, number>();
    return (open: number): number => {
      const passed: Array<number> = [];
      let end: number | undefined;
      let run = 0;
      for (let at = open + slashes + 1; end === undefined; at += 1) {
        if (at >= text.length) end = text.length;
        else if (text[at] === "\\") run += 1;
        else if (text[at] === '"' && run % (2 * slashes + 2) === slashes) end = at + 1;
        else if (text[at] === "$" && text[at + 1] === "(") {
          const after = parenEnd(at + 1);
          end = closes.get(after);
          passed.push(after);
          at = after - 1;
          run = 0;
        } else run = 0;
      }
      for (const after of passed) closes.set(after, end);
      return end;
    };
  };
  const doubleQuoteEnd = closeAfterParens(0);
  const escapedDoubleQuoteEnd = closeAfterParens(1);
  return (at: number, last: number): number | null | undefined => {
    const char = text[at];
    const end = char === "`" ? quoteEnd(text, at, last) : quotedPartEnd(text, at, last);
    if (!end || char === "'" || char === "`" || !text.slice(at, end).includes("$(")) return end;
    return char === '"' ? doubleQuoteEnd(at) : escapedDoubleQuoteEnd(at);
  };
}

/**
 * Whether the quote at `at` ends its argument: only other closing quotes stand
 * between it and a space, an operator or a bracket. Else more text is glued on,
 * as in `'TOKEN=a'"b c"`.
 */
function endsArgument(text: string, at: number): boolean {
  ARGUMENT_CLOSE.lastIndex = at;
  return ARGUMENT_CLOSE.test(text);
}
const ARGUMENT_CLOSE = /(?:\\?["'\u0001])+(?:$|[\s;&|)\]},])/y;

/**
 * Where the shell word that starts at each place ends, asked in rising order:
 * the close of the quoted part it stands in at the latest. A quote that does
 * not close in time is a letter. A word met again keeps the end it had.
 *
 * An odd apostrophe earlier (a comment, `'\''`) can put that close in the wrong
 * place. So a value that opens a quote runs at least to where that one closes,
 * and text glued to the close still belongs to the value.
 */
function wordEnds(text: string) {
  const quoteClose = innerQuoteCloses(text);
  const parenEnd = parenEnds(text);
  const partEnd = partEnds(text, parenEnd);
  /** Per place, one more than the end found before, with no limit and up to `limits`. */
  const endsToEnd = new Uint32Array(text.length + 1);
  const endsInQuotes = new Uint32Array(text.length + 1);
  const limits = new Uint32Array(text.length + 1);
  const walk = (start: number, limit: number): number => {
    let last = limit;
    const passed: Array<number> = [];
    /** How many of those were passed before the limit went away. */
    let limited = 0;
    let end: number | null = null;
    for (let at = start; end === null;) {
      const before =
        last === text.length ? endsToEnd[at]! : limits[at] === last ? endsInQuotes[at]! : 0;
      const char = text[at]!;
      if (before > 0) end = before - 1;
      else if (at === last && last < text.length && !endsArgument(text, at))
        // More text is glued on; this quote may as well open the next part.
        last = text.length;
      // Quotes inside `$(...)` start anew, so it may have run past `last`.
      else if (at >= last || /[\s;&|]/.test(char)) end = at;
      else {
        limited += last === text.length ? 0 : 1;
        passed.push(at);
        const quoted = partEnd(at, last);
        if (quoted) at = quoted;
        else if (quoted === null && char !== "\\" && at === start && last === text.length)
          end = last;
        else if (char === "$" && text[at + 1] === "(") at = parenEnd(at + 1);
        else at += char === "\\" ? 2 : 1;
      }
    }
    for (const [index, at] of passed.entries())
      if (index >= limited) endsToEnd[at] = end + 1;
      else {
        endsInQuotes[at] = end + 1;
        limits[at] = limit;
      }
    return end;
  };
  return {
    from: (start: number): number => {
      const last = quoteClose(start);
      // `'\''` before a value: `quoteViews` reads it as the quote it stands for.
      if (/^(?:'\\''|'"'"')/.test(text.slice(start, start + 5))) return start;
      // An empty value, unless a quote opens here after an odd one before.
      if (last === start && start < text.length)
        return quotedPartEnd(text, start, text.length) || !endsArgument(text, start)
          ? walk(start, text.length)
          : start;
      const runsPast = (quotedPartEnd(text, start, text.length) ?? 0) > last;
      return walk(start, runsPast ? text.length : last);
    },
    /** The end of a word already begun before `start`, where a quote may open. */
    rest: (start: number): number => walk(start, text.length),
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

/** For places asked in rising order: whether one of the parts, in order too, holds it. */
function hiddenPlaces(parts: ReadonlyArray<Hidden>): (place: number) => boolean {
  let next = 0;
  return (place) => {
    while (next < parts.length && parts[next]!.stop <= place) next += 1;
    return next < parts.length && parts[next]!.start <= place;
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
  String.raw`(?<![^\s"'])(?:-H|--header)(?:[ \t=]|\\\r?\n)*(\\?["']|)\u0001*([A-Za-z_][A-Za-z0-9_.-]*):[ \t]*${SCHEME}`,
  "gi",
);
/** A bare `Name: `; group 1 is the name. */
const BARE_FIELD = new RegExp(
  String.raw`(?<![A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]*):[ \t]+${SCHEME}`,
  "gi",
);
/** `--flag ` before its value, on the next line after a `\` or not; group 1 is the flag. */
const FLAG = new RegExp(String.raw`(?<![^\s"'])(-{1,2}[A-Za-z][A-Za-z0-9_-]*)(?:\s|\\\r?\n)+`, "g");
/** `-u ` or `--user=` before a name; group 1 or 2 is the quote around the name. */
const USER_FLAG = /(?<![^\s"'])(?:(?<=(["']))|)(?:-u|--user)(?:[ \t=]|\\\r?\n)*(\\?["']|)/g;
/** The name up to its colon, with spaces in it when quoted. */
const USER_NAMES = {
  "": /(?:[^\s:"'\\]|\\(?!["'\r\n]))*:/y,
  '"': /[^:"\r\n]*:/y,
  "'": /[^:'\r\n]*:/y,
};
/** `1000:1000` (user and group), `src/a.ts:12` or a URL. */
const NOT_A_LOGIN =
  /(?:\d+:\d+|[^\s:"'/]*\/[^\s:"']*\.\w+:\d+)(?=$|[\s"'])|(?:https?|ssh|git|file):\/\//y;

/** Where the password starts after `-u name:`, or null when none follows. */
function userPasswordStart(text: string, match: RegExpExecArray): number | null {
  const from = match.index + match[0].length;
  const quote = (match[2] || match[1] || "").slice(-1) as keyof typeof USER_NAMES;
  const name = USER_NAMES[quote];
  NOT_A_LOGIN.lastIndex = from;
  name.lastIndex = from;
  if (NOT_A_LOGIN.test(text)) {
    // `"1000:1000 x"` is a login: in quotes the number has to end the argument.
    const at = NOT_A_LOGIN.lastIndex;
    if (quote === "" || text[at - 1] === "/" || text.startsWith(match[2] || quote, at)) return null;
  }
  return name.test(text) ? name.lastIndex : null;
}

/** The script in `bash -c "TOKEN=x pnpm test"`, whose first word ends at a space. */
const SCRIPT_BEFORE = /(?:^|\s)-[A-Za-z]{0,8}c\s+$/;

/**
 * Where the argument ends whose first word holds the name at `name`: at the close
 * of its quote, as in `-e "NAME=a b"` and `"--env=NAME=a b"`, or at the end of a
 * text that is one argument. A field of a URL or form ends at the next `&`.
 * Else 0: the value ends where its word ends.
 */
function argumentEnds(text: string, isOneArgument: boolean) {
  const partEnd = partEnds(text, parenEnds(text));
  const closeOf = (at: number): number => {
    if (at < 0) return isOneArgument ? text.length : 0;
    if (text[at] !== '"' && text[at] !== "'") return 0;
    // Two backslashes are a letter; an odd one belongs to the quote.
    let slashes = 0;
    while (text[at - 1 - slashes] === "\\") slashes += 1;
    const width = slashes % 2 === 0 ? 1 : 2;
    // `\'` opens a part only in `$'...'`, which `quoteViews` reads.
    if (width === 2 && text[at] === "'") return 0;
    const open = at + 1 - width;
    if (SCRIPT_BEFORE.test(text.slice(Math.max(0, open - 16), open))) return 0;
    const end = partEnd(open, text.length);
    return end ? end - width : text.length;
  };
  /** The last name asked for, and the close found for its word. */
  let last = { name: 0, close: closeOf(-1) };
  let ampersand = -1;
  return (name: number, start: number): number => {
    let at = name - 1;
    while (
      at >= last.name &&
      !/[\s;|{"']/.test(text[at]!) &&
      !(text[at] === "&" && text[at - 1] === "&")
    )
      at -= 1;
    const close = at < last.name ? last.close : closeOf(at);
    last = { name, close };
    if (close <= start || !/[?&]/.test(text[name - 1] ?? "")) return close;
    if (ampersand < start) {
      const next = text.indexOf("&", start);
      ampersand = next === -1 ? text.length : next;
    }
    return Math.min(close, ampersand);
  };
}

/**
 * Where a value ends, asked in rising order: the furthest that its word, its
 * argument and its own quotes say. The last is the rule this file began with, so
 * no value is shown that it hid, whatever quotes stand around it.
 */
function valueEnds(text: string, isOneArgument: boolean) {
  const word = wordEnds(text);
  const argumentEnd = argumentEnds(text, isOneArgument);
  /** Past the quote at `close` when more text is glued to it. */
  const withGlued = (close: number): number => {
    const quote = text[close] === "\\" ? text[close + 1] : text[close];
    return (quote === '"' || quote === "'") && !endsArgument(text, close)
      ? word.rest(close)
      : close;
  };
  const valueEnd = (start: number, name: number): number => {
    const close = argumentEnd(name, start);
    // Hidden before, up to the close of its quote: `'API_KEY=[redacted]'`.
    if (close === start + REDACTED.length && text.startsWith(REDACTED, start))
      return withGlued(close);
    const quoted = /["']/.test(text[start] ?? "") ? quoteEnd(text, start, text.length) : null;
    return Math.max(word.from(start), close > start ? withGlued(close) : 0, quoted ?? 0);
  };
  return { valueEnd, withGlued };
}

/** Redacts the secrets inside a command text. */
export const redactCommandText = (text: string): string => redactText(text, false);

/** `isOneArgument`: spaces and operators in the text belong to its values. */
function redactText(text: string, isOneArgument: boolean): string {
  const shown = text.replace(URL_CREDENTIALS, `$1${REDACTED}@`);
  const hidden = quoteViews(shown).flatMap(({ view, holds }) =>
    hiddenParts(view, isOneArgument).filter(holds),
  );
  // Keep no command text once it is done.
  escapedCloses = { text: "", ends: [] };
  return hide(shown, hidden).replace(SECRET_PREFIX, REDACTED);
}

/** A letter that no rule knows. */
const FILLER = "\u0001";
/** A `'` inside a `'...'` script: `'\''`, `'"'"'`, or `\'` in `$'...'`. */
const INNER_APOSTROPHE = /'\\''|'"'"'|\\'/g;

/**
 * The text, and when a script in single quotes has its own single quotes, the
 * text as that script reads: `'\''` becomes a `"` of the same length, so every
 * place stays where it is. Once more without the other `"`, which may be
 * letters of a value between two of those; `holds` says for which parts.
 */
function quoteViews(text: string): Array<{ view: string; holds: (part: Hidden) => boolean }> {
  const all = { view: text, holds: () => true };
  const inner = [...text.matchAll(INNER_APOSTROPHE)].map(({ index }) => index);
  if (inner.length === 0) return [all];
  const read = (rest: string) =>
    rest.replace(INNER_APOSTROPHE, (found, at: number) =>
      /\s/.test(rest[at - 1] ?? " ")
        ? `${" ".repeat(found.length - 1)}"`
        : `"${FILLER.repeat(found.length - 1)}`,
    );
  const lettersOnly = text.replace(/'"'"'|"/g, (found) => (found === '"' ? FILLER : found));
  const holdsInner = ({ start, stop }: Hidden) => (firstFrom(inner, start) ?? Infinity) <= stop;
  return [all, { ...all, view: read(text) }, { view: read(lettersOnly), holds: holdsInner }];
}

/** What to hide in one reading of the text. */
function hiddenParts(shown: string, isOneArgument: boolean): Array<Hidden> {
  const wordsAfter = (head: RegExp, isSecret: (name: string) => boolean) => {
    const { valueEnd } = valueEnds(shown, isOneArgument);
    return valuesAfter(shown, head, (match, start) =>
      isSecret(match[1]!) ? valueEnd(start, match.index) : null,
    );
  };
  const userPasswords = () => {
    const { valueEnd } = valueEnds(shown, isOneArgument);
    return [...shown.matchAll(USER_FLAG)].flatMap((match): Array<Hidden> => {
      const start = userPasswordStart(shown, match);
      if (start === null) return [];
      const stop = valueEnd(start, match.index + (match[2] ? match[0].length : 0));
      return stop > start ? [{ start, stop }] : [];
    });
  };
  const header = valueEnds(shown, isOneArgument);
  const headerPartEnd = partEnds(shown, parenEnds(shown));
  const headers = valuesAfter(
    shown,
    HEADER,
    outermost((match, start) => {
      if (!isSecretHeader(match[2]!)) return null;
      const quote = match[1]!;
      if (quote === "") return header.valueEnd(start, match.index);
      // The quote is already open: the value runs to its close, which stays.
      const open = match.index + match[0].indexOf(quote);
      const end = headerPartEnd(open, shown.length) ?? null;
      return end === null ? shown.length : header.withGlued(end - quote.length);
    }),
  );
  // The header's own quotes say best where it ends, so a name in it adds nothing.
  const inHeader = hiddenPlaces(headers);
  return [
    ...valuesAfter(
      shown,
      JSON_FIELD,
      outermost((match, start) =>
        SECRET_NAME.test(match[1]!) ? jsonValueEnd(shown, start) : null,
      ),
    ),
    ...headers,
    ...wordsAfter(BARE_FIELD, isSecretLabel).filter(({ start }) => !inHeader(start)),
    ...wordsAfter(ASSIGNMENT, (name) => SECRET_NAME.test(name)),
    ...wordsAfter(FLAG, isSecretFlag),
    ...userPasswords(),
  ];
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
    if (isSecretFlag(previous)) return REDACTED;
    const user = /^(?:-u|--user)$/.test(previous)
      ? /^(?!\d+:\d+$|[^:/]*\/[^:]*\.\w+:\d+$|(?:https?|ssh|git|file):\/\/)([^:]*:)[^]/.exec(arg)
      : null;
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
    return redactText(arg, !SHELL_TEXT_FLAG.test(previous));
  });
}
