// Which findings did a change add? The gate, the replay and the search for the change that
// introduced a bug all ask here, so a score means what the gate would have done.
//
// A finding is the same one only when rule, message, declaration and flagged code all agree.
// Findings match one to one, so an old finding never makes room for a new one. Code that moved
// matches across files or declarations only when the old place is gone or the new one is new.

const DECLARATION =
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:(?:function\*?|class|interface|enum|const|let|var|def|func|fun)\s+([\w$]+)|(?:(?:public|private|static|readonly|override)\s+)*([\w$]+)\s*(?:\([^)]*\)\s*(?::[^{]*)?\{|:\s*(?:async\s*)?(?:\(|function)))/u;
const NOT_A_NAME = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "else",
  "do",
  "try",
]);

/** The nearest declaration around a line, by indentation. Empty at the top of a file. */
export const enclosing = (lines, line) => {
  let indent = lines[line - 1]?.search(/\S/u) ?? 0;
  const own = DECLARATION.exec(lines[line - 1] ?? "");
  const first = own?.[1] ?? own?.[2];
  if (first && !NOT_A_NAME.has(first)) return first;
  for (let at = line - 2; at >= 0 && indent > 0; at--) {
    const here = lines[at].search(/\S/u);
    if (here < 0 || here >= indent) continue;
    indent = here;
    const found = DECLARATION.exec(lines[at]);
    const name = found?.[1] ?? found?.[2];
    if (name && !NOT_A_NAME.has(name)) return name;
  }
  return "";
};

/** Flagged code without its layout. */
export const plain = (text) =>
  text
    .replaceAll(/\s+/gu, " ")
    .replaceAll(/,? ?([)\]}])/gu, "$1")
    .replaceAll(/([([{]) /gu, "$1")
    .trim();

const order = (left, right) =>
  left.file < right.file
    ? -1
    : left.file > right.file
      ? 1
      : left.line - right.line ||
        (left.message < right.message ? -1 : left.message > right.message ? 1 : 0);
const sameCode = (left, right) =>
  left.rule === right.rule && left.message === right.message && left.text === right.text;

/**
 * Pairs the findings of two sides. A side is `{ tree: { files, read }, found }` and a finding
 * `{ rule, file, line, message, text, symbol }`. Returns the findings only `after` has, those
 * only `before` has, and the pairs.
 */
export const matchFindings = (before, after) => {
  const left = new Set([...before.found].sort(order));
  const has = (side) => (side.known ??= new Set(side.tree.files));
  const names = (side, file, symbol) =>
    symbol !== "" &&
    new RegExp(`(?<![\\w$])${symbol.replaceAll("$", "\\$")}(?![\\w$])`, "u").test(
      side.tree.read(file) ?? "",
    );
  const pairs = [];
  let rest = [...after.found].sort(order);
  for (const same of [
    (old, item) => old.file === item.file && old.symbol === item.symbol,
    // The declaration was renamed, or its code went to a new one.
    (old, item) =>
      old.file === item.file &&
      (!names(after, item.file, old.symbol) || !names(before, item.file, item.symbol)),
    // The file was renamed, or the code went to a new file.
    (old, item) =>
      old.file !== item.file && (!has(after).has(old.file) || !has(before).has(item.file)),
  ]) {
    rest = rest.filter((item) => {
      for (const old of left) {
        if (!sameCode(old, item) || !same(old, item)) continue;
        left.delete(old);
        pairs.push([old, item]);
        return false;
      }
      return true;
    });
  }
  return { added: rest, removed: [...left], pairs };
};
