// Reads any commit of the repository without checking it out.
import * as NodeChildProcess from "node:child_process";

const MAX = 1 << 30;
const git = (root, args, input) =>
  NodeChildProcess.execFileSync("git", args, { cwd: root, maxBuffer: MAX, input });

/** The text of each Git object name (`<commit>:<path>` or a blob id), undefined when absent. */
export const readObjects = (root, names) => {
  const texts = [];
  for (let start = 0; start < names.length; start += 2_000) {
    const batch = names.slice(start, start + 2_000);
    const out = git(root, ["cat-file", "--batch"], `${batch.join("\n")}\n`);
    let at = 0;
    for (const _ of batch) {
      const end = out.indexOf(10, at);
      const header = out.subarray(at, end).toString("utf8");
      at = end + 1;
      if (header.endsWith(" missing")) {
        texts.push(undefined);
        continue;
      }
      const size = Number(header.split(" ").at(-1));
      texts.push(out.subarray(at, at + size).toString("utf8"));
      at += size + 1;
    }
  }
  return texts;
};

const blobs = new Map();
/** Forgets the files read so far. */
export const clearBlobs = () => blobs.clear();

/** `{ files, read(path) }` over a commit. `prefetch` loads many files with one Git process. */
export const commitTree = (root, commit) => {
  const ids = new Map();
  for (const row of git(root, ["ls-tree", "-r", "-z", commit]).toString("utf8").split("\0")) {
    const [meta, file] = row.split("\t");
    if (!file || file.startsWith(".repos/")) continue;
    const [mode, type, id] = meta.split(" ");
    if (type === "blob" && mode !== "120000") ids.set(file, id);
  }
  const prefetch = (files) => {
    const wanted = [
      ...new Set(files.map((file) => ids.get(file)).filter((id) => id && !blobs.has(id))),
    ];
    if (wanted.length === 0) return;
    for (const [index, text] of readObjects(root, wanted).entries()) blobs.set(wanted[index], text);
  };
  return {
    files: [...ids.keys()],
    prefetch,
    read: (file) => {
      const id = ids.get(file);
      if (!id) return undefined;
      if (!blobs.has(id)) prefetch([file]);
      return blobs.get(id);
    },
  };
};
