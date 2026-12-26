// Which findings did a change add? Used by the gate (merge base against head) and by the replay.
// Findings are matched one to one, so there is no allowance to raise: fixing one old finding does
// not make room for a new one, while moving or lightly editing flagged code adds nothing.

const words = (text) => new Set(text.match(/[\p{L}\p{N}_$]+/gu) ?? []);

const alike = (left, right) => {
  const a = words(left);
  const b = words(right);
  if (a.size === 0 || b.size === 0) return left === right;
  let both = 0;
  for (const word of a) if (b.has(word)) both += 1;
  return (2 * both) / (a.size + b.size) >= 0.6;
};

/** Each finding is `{ rule, file, line, message, text }`; `text` is the flagged line, trimmed. */
export const addedFindings = (before, after) => {
  const byRule = new Map();
  for (const old of before) {
    if (!byRule.has(old.rule)) byRule.set(old.rule, new Set());
    byRule.get(old.rule).add(old);
  }
  // Exact text first, in the same file and then in any other (a move); then an edit in place.
  let rest = after;
  for (const same of [
    (old, item) => old.file === item.file && old.text === item.text,
    (old, item) => old.text === item.text,
    (old, item) => old.file === item.file && alike(old.text, item.text),
  ]) {
    rest = rest.filter((item) => {
      const left = byRule.get(item.rule);
      if (!left) return true;
      for (const old of left) {
        if (!same(old, item)) continue;
        left.delete(old);
        return false;
      }
      return true;
    });
  }
  return rest;
};
