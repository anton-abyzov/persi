// @effect-diagnostics nodeBuiltinImport:off -- Which file is under a name is told by its inode, through node:fs.
/** Which file on disk a live session is on, and what became of it. */
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

/**
 * One name for a file however its path is spelled, in the case the disk
 * holds it in; null when its folder is gone. A file that is not there yet is
 * named by its folder and the name asked for.
 */
export const fileIdentity = (absolutePath: string): Promise<string | null> =>
  NodeFSP.realpath(absolutePath).catch(() =>
    NodeFSP.realpath(NodePath.dirname(absolutePath)).then(
      (folder) => NodePath.join(folder, NodePath.basename(absolutePath)),
      () => null,
    ),
  );

/** A file the disk would not describe right now; it is not taken for deleted. */
const UNREADABLE = "unreadable";

/** Which file a stat signature describes, where the system tells files apart. */
export const fileOf = (signature: string): string | undefined => {
  const inode = signature.split(":")[2];
  return inode === undefined || inode === "" || inode === "0" ? undefined : inode;
};

/** What tells one state of the file from the next; null only when the file is not there. */
export const statSignature = (absolutePath: string): Promise<string | null> =>
  NodeFSP.stat(absolutePath).then(
    (stat) => `${stat.size}:${stat.mtimeMs}:${stat.ino}`,
    (error: NodeJS.ErrnoException) =>
      error.code === "ENOENT" || error.code === "ENOTDIR" ? null : UNREADABLE,
  );

/**
 * Keeps hold of the file under a name, so that once another file is there it
 * can still be asked whether the first one was saved over or went elsewhere.
 */
export class HeldFile {
  #fd: number | null = null;
  #file: string | undefined;

  /** Hold the file `signature` describes, letting go of the one held before. */
  hold(absolutePath: string, signature: string): void {
    const file = fileOf(signature);
    if (file !== undefined && file === this.#file) return;
    this.release();
    // Windows does not let a file be replaced while it is open, so none is held there.
    if (file === undefined || NodePath.sep === "\\") return;
    try {
      this.#fd = NodeFS.openSync(
        absolutePath,
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK | NodeFS.constants.O_NOFOLLOW,
      );
      this.#file = file;
      if (String(NodeFS.fstatSync(this.#fd).ino) !== file) this.release();
    } catch {
      this.release();
    }
  }

  /** How many names the held file still has; null when that is not known. */
  #names(): number | null {
    try {
      return this.#fd === null ? null : NodeFS.fstatSync(this.#fd).nlink;
    } catch {
      return null;
    }
  }

  /** Whether the held file has no name any more. False when that is not known. */
  gone(): boolean {
    return this.#names() === 0;
  }

  /** Asked once another file has its name: whether the held one went elsewhere. False when not known. */
  elsewhere(): boolean {
    return (this.#names() ?? 0) > 0;
  }

  release(): void {
    const fd = this.#fd;
    this.#fd = null;
    this.#file = undefined;
    if (fd === null) return;
    try {
      NodeFS.closeSync(fd);
    } catch {
      // Closed already.
    }
  }
}
