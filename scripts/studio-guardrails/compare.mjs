// Which findings did a change add? The gate, the replay and the search for the change that
// introduced a bug all ask here, so a score means what the gate would have done.
//
// A finding is the same one only when rule, message, declaration and flagged code all agree.
// Findings match one to one, so an old finding never makes room for a new one. Across files or
// declarations they match only when the file or the declaration itself was renamed or moved.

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

/** Whether a file declares this name: `name` itself, or `func name` when the keyword is known. */
const declares = (text, symbol) =>
  symbol.includes(" ")
    ? new RegExp(`\\b${symbol}(?!\\w)`, "u").test(text)
    : text.split("\n").some((line) => {
        const found = DECLARATION.exec(line);
        return (found?.[1] ?? found?.[2]) === symbol;
      });

/** Flagged code without its layout. */
export const plain = (text) =>
  text
    .replaceAll("'", '"')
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
        (left.column ?? 0) - (right.column ?? 0) ||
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
  const names = (side, file, symbol) => declares(side.tree.read(file) ?? "", symbol);
  // Its old name is gone where it was, and its new name was not there before.
  const moved = (old, item) =>
    old.symbol !== "" &&
    item.symbol !== "" &&
    !names(after, old.file, old.symbol) &&
    !names(before, item.file, item.symbol);
  const pairs = [];
  let rest = [...after.found].sort(order);
  for (const same of [
    (old, item) => old.file === item.file && old.symbol === item.symbol,
    // The declaration was renamed.
    (old, item) => old.file === item.file && moved(old, item),
    // The file was renamed, or the declaration went to another file.
    (old, item) =>
      old.file !== item.file &&
      old.symbol === item.symbol &&
      ((!has(after).has(old.file) && !has(before).has(item.file)) || moved(old, item)),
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
