/**
 * Whether a folder an agent registers as a project (studio_project_create)
 * starts with "Trust this checkout's agent settings" off. studio_project_clone
 * remembers its clones only until a restart, and an agent may also clone with
 * git in its own shell, so any folder in a git repository that names a remote
 * counts as a clone. A repository made here with git init names none until
 * it is published. A person adding a folder in the app is not judged here.
 */
import { folderInClonedRepository } from "../../../project/checkoutRemote.ts";
import { isAgentClone } from "./agentClone.ts";

/**
 * Whether a folder an agent registers starts untrusted: a clone, however it was
 * made. A link is judged as written and by the folder it points to.
 */
export const agentRegisteredFolderUntrusted = (folder: string): boolean =>
  isAgentClone(folder) || folderInClonedRepository(folder);
