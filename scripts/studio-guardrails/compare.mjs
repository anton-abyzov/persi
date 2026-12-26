// Which findings did a change add? The gate, the replay and the search for the change that
// introduced a bug all ask here, so a score means what the gate would have done.
//
// A finding is the same one only when rule, message, enclosing declarations and flagged call all
// agree. Findings match one to one, so an old finding never makes room for a new one. Across
// files or declarations they match only when the file or the declaration itself was renamed or
// moved.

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
 * Pairs the findings of two sides. A side is `{ files, scopes, found }`: its files as a Set, the
 * declarations a file has as a Set, and findings `{ rule, file, line, message, text, symbol }`.
 * Returns the findings only `after` has, those only `before` has, and the pairs.
 */
export const matchFindings = (before, after) => {
  const left = new Set([...before.found].sort(order));
  // Its declaration is gone where it was, and was not there before where it is.
  const moved = (old, item) =>
    old.symbol !== "" &&
    item.symbol !== "" &&
    !after.scopes(old.file).has(old.symbol) &&
    !before.scopes(item.file).has(item.symbol);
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
      ((!after.files.has(old.file) && !before.files.has(item.file)) || moved(old, item)),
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
