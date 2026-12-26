// One way to read the repository for invariants: the working copy (CI) or any commit (replay).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const MAX = 1 << 30;
const git = (root, args, input) =>
  NodeChildProcess.execFileSync("git", args, { cwd: root, maxBuffer: MAX, input });

/** `{ files: string[], read(path): string | undefined }` over the checked-out files Git tracks. */
export const workingTree = (root) => {
  const files = git(root, ["ls-files", "-z"])
    .toString("utf8")
    .split("\0")
    .filter((file) => file && !file.startsWith(".repos/"));
  const known = new Set(files);
  return {
    files: files.filter((file) => NodeFS.existsSync(NodePath.join(root, file))),
    read: (file) => {
      if (!known.has(file)) return undefined;
      try {
        return NodeFS.readFileSync(NodePath.join(root, file), "utf8");
      } catch {
        return undefined;
      }
    },
  };
};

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

/** The same over a commit. `prefetch` loads many files with one Git process. */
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
