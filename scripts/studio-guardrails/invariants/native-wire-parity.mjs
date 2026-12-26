// The phone apps repeat the contract's closed lists (error codes, item types, statuses) by hand.
// Any Swift switch, enum or list, or Kotlin when or set, in the wire modules that already repeats
// at least half of one contract list must name every member of it. A member that a phone leaves
// out on purpose has a comment in or just above that list, `// member: why`.
const STRING = /"((?:[^"\\\n]|\\.)*)"/gu;
const STRINGS_ONLY = /^\s*(?:"[^"\n]*",?\s*)+$/u;
const CONTRACTS = /^packages\/contracts\/src\/(?![^/]*\.test\.)[^/]+\.ts$/u;
const WIRE =
  /^apps\/(?:ios\/SWCKit\/Sources\/SWCWire|android\/wire\/src\/main)\/.+\.(?:swift|kt)$/u;
const MIN_MEMBERS = 4;
const MIN_FIT = 0.85;
const MIN_COVER = 0.5;
// A bare list or set of half the members is usually a chosen subset ("statuses that mean busy").
const MIN_COVER_LIST = 0.6;

const strings = (text) => [...text.matchAll(STRING)].map((match) => match[1]);
const lineOf = (text, index) => text.slice(0, index).split("\n").length;

/** Text from the bracket at `start` to its partner, skipping strings and line comments. */
const block = (text, start) => {
  const open = text[start];
  const shut = { "(": ")", "[": "]", "{": "}" }[open];
  let depth = 0;
  for (let at = start; at < text.length; at++) {
    const char = text[at];
    if (char === '"') {
      for (at++; at < text.length && text[at] !== '"' && text[at] !== "\n"; at++) {
        if (text[at] === "\\") at++;
      }
    } else if (char === "/" && text[at + 1] === "/") {
      while (at < text.length && text[at] !== "\n") at++;
    } else if (char === open) depth++;
    else if (char === shut && --depth === 0) return text.slice(start, at + 1);
  }
  return text.slice(start);
};

/** The items of a bracketed list, split at its own commas. */
const items = (body) => {
  const parts = [];
  let depth = 0;
  let from = 1;
  for (let at = 0; at < body.length; at++) {
    const char = body[at];
    if (char === '"') at = Math.max(at, body.indexOf('"', at + 1));
    else if (char === "/" && (body[at + 1] === "/" || body[at + 1] === "*")) {
      const end = body[at + 1] === "/" ? body.indexOf("\n", at) : body.indexOf("*/", at) + 1;
      at = end < at ? body.length : end;
    } else if ("([{".includes(char)) depth++;
    else if (")]}".includes(char)) depth--;
    if ((char === "," && depth === 1) || at >= body.length - 1) {
      parts.push(body.slice(from, at).trim());
      from = at + 1;
    }
  }
  return parts.filter(Boolean);
};

/** The literal a tagged struct carries, its own or one spread into it, or undefined. */
const tagOf = (part, text, depth = 0) => {
  if (/^\w+$/u.test(part)) {
    const at = depth < 4 && new RegExp(`const ${part}\\b[^=\\n]*=\\s*[\\w.]*[({]`, "u").exec(text);
    return at ? tagOf(block(text, at.index + at[0].length - 1), text, depth + 1) : undefined;
  }
  const fields = part.indexOf("{");
  if (fields < 0) return undefined;
  const own = items(block(part, fields));
  for (const field of own) {
    const tag =
      /^(?:\/\*[\s\S]*?\*\/\s*|\/\/.*\n\s*)*(?:type|kind|_tag): Schema\.(?:Literal|tag)\("([^"]+)"\)/u.exec(
        field,
      );
    if (tag) return tag[1];
  }
  for (const field of own) {
    const spread = /^\.\.\.(\w+)$/u.exec(field);
    const tag = spread && tagOf(spread[1], text, depth + 1);
    if (tag) return tag;
  }
  return undefined;
};

/** Closed lists of a contract file: `Schema.Literals([...])` and unions of tagged structs. */
const contractLists = (file, text) => {
  const lists = [];
  const add = (index, name, members) => {
    const list = [...new Set(members)];
    if (list.length >= MIN_MEMBERS) lists.push({ file, name, members: list });
  };
  for (const match of text.matchAll(/Schema\.Literals\(\s*\[/gu)) {
    const before = text.slice(Math.max(0, match.index - 200), match.index);
    const name =
      /(?:const (\w+)(?: *:[^=\n]*)? *=|(\w+):)\s*(?:Schema\.\w+\(\s*)*$/u.exec(before) ?? [];
    add(
      match.index,
      name[1] ?? name[2] ?? "a list",
      strings(block(text, match.index + match[0].length - 1)),
    );
  }
  for (const match of text.matchAll(/const (\w+)[^=\n]*= Schema\.Union\(\s*\[/gu)) {
    const body = block(text, match.index + match[0].length - 1);
    const members = items(body)
      .map((part) => tagOf(part, text))
      .filter(Boolean);
    add(match.index, match[1], members);
  }
  return lists;
};

/** The members of a switch, or none when its arms sort members into groups: it has a real default. */
const arms = (found) => {
  const each = [...found].map((arm) => strings(arm[1]));
  return each.some((arm) => arm.length > 2) ? [] : each.flat();
};

const swiftLists = (text) => {
  const lists = [];
  for (const match of text.matchAll(/\bswitch [^{\n]*\{/gu)) {
    const body = block(text, match.index + match[0].length - 1);
    const indent = /\n( *)case /u.exec(body)?.[1];
    if (indent === undefined) continue;
    const found = body.matchAll(new RegExp(`\\n${indent}case ((?:"[^"\\n]*"(?:,\\s*)?)+)`, "gu"));
    lists.push({ index: match.index, members: arms(found) });
  }
  for (const match of text.matchAll(/enum \w+: String\b[^{\n]*\{/gu)) {
    if (match[0].includes("CodingKey")) continue;
    const members = [];
    const body = block(text, match.index + match[0].length - 1);
    for (const [, cases] of body.matchAll(/^ *case ([\w`]+(?:[^\n(:]*))$/gmu)) {
      for (const part of cases.split(/,\s*/u)) {
        const item = /^`?(\w+)`?(?:\s*=\s*"(.*)")?$/u.exec(part.trim());
        if (item) members.push(item[2] ?? item[1]);
      }
    }
    lists.push({ index: match.index, members });
  }
  for (const match of text.matchAll(/\[\s*"/gu)) {
    const body = block(text, match.index).slice(1, -1);
    if (STRINGS_ONLY.test(body))
      lists.push({ index: match.index, members: strings(body), cover: MIN_COVER_LIST });
  }
  return lists;
};

const kotlinLists = (text) => {
  const lists = [];
  for (const match of text.matchAll(/\bwhen(?: \([^{\n]*\))? \{/gu)) {
    const body = block(text, match.index + match[0].length - 1);
    const indent = /\n( *)\S/u.exec(body)?.[1] ?? "";
    const found = body.matchAll(new RegExp(`\\n${indent}((?:"[^"\\n]*"(?:,\\s*)?)+) ->`, "gu"));
    lists.push({ index: match.index, members: arms(found) });
  }
  for (const match of text.matchAll(/\b(?:setOf|listOf)\(\s*"/gu)) {
    const body = block(text, text.indexOf("(", match.index)).slice(1, -1);
    if (STRINGS_ONLY.test(body))
      lists.push({ index: match.index, members: strings(body), cover: MIN_COVER_LIST });
  }
  return lists;
};

/** The contract list a native list repeats: the closest fit, or undefined when none is close. */
const counterpart = (members, contracts, minCover = MIN_COVER) => {
  let best;
  for (const list of contracts) {
    const shared = members.filter((member) => list.members.includes(member)).length;
    const fit = shared / members.length;
    const cover = shared / list.members.length;
    if (fit < MIN_FIT || cover < minCover) continue;
    const score = 2 * fit + cover;
    if (!best || score > best.score) best = { score, list };
  }
  return best?.list;
};

/** The line comments inside the list at `index` and those directly above its line. */
const comments = (text, index) => {
  const open = index + text.slice(index).search(/[([{]/u);
  const before = text.slice(0, index).split("\n").slice(0, -1);
  const from = before.findLastIndex((line) => !/^\s*\/\//u.test(line)) + 1;
  return (
    `${before.slice(from).join("\n")}\n${text.slice(index, open)}${block(text, open)}`.match(
      /\/\/.*/gu,
    ) ?? []
  );
};
const explains = (note, member) => {
  const at = note.indexOf(`${member}:`);
  return (
    at >= 0 && !/[\w.-]/u.test(note[at - 1] ?? "") && /\w/u.test(note.slice(at + member.length + 1))
  );
};
/** What names the list, so two lists of one file stay apart. */
const declaration = (text, index) =>
  text
    .slice(0, text.indexOf("\n", index) < 0 ? undefined : text.indexOf("\n", index))
    .split("\n")
    .reverse()
    .map((line) => /\b(?:func|fun|var|let|val|enum|init)\b\s*([\w`]*)/u.exec(line)?.[0])
    .find(Boolean) ?? "";

export default {
  name: "native-wire-parity",
  source: import.meta.filename,
  reads: new RegExp(`${CONTRACTS.source}|${WIRE.source}`, "u"),
  run(tree) {
    const native = tree.files.filter((file) => WIRE.test(file));
    if (native.length === 0) return [];
    const sources = tree.files.filter((file) => CONTRACTS.test(file));
    tree.prefetch?.([...native, ...sources]);
    const contracts = sources.flatMap((file) => contractLists(file, tree.read(file) ?? ""));
    const findings = [];
    for (const file of native) {
      const text = tree.read(file) ?? "";
      for (const item of file.endsWith(".swift") ? swiftLists(text) : kotlinLists(text)) {
        const members = [...new Set(item.members)];
        if (members.length < MIN_MEMBERS) continue;
        const list = counterpart(members, contracts, item.cover);
        const near = comments(text, item.index);
        for (const member of list?.members ?? []) {
          if (members.includes(member) || near.some((note) => explains(note, member))) continue;
          findings.push({
            file,
            line: lineOf(text, item.index),
            symbol: declaration(text, item.index),
            inputs: [list.file],
            message: `This list repeats ${list.name} from ${list.file} but leaves out "${member}", which the server can send. Handle it here, or say why the phone ignores it in a comment at this list: `, // ${member}: why`.`,
          });
        }
      }
    }
    return findings;
  },
};
