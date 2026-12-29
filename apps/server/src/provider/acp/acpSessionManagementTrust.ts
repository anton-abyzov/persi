/**
 * ACP session management for a project's folder, told whether the person
 * trusts that checkout. Session list and delete and the provider settings
 * calls start the agent in the folder; for an untrusted checkout each call
 * carries `untrustedCheckout`, so Gemini is started as a session would be.
 * Logout runs in the server's own folder and is left alone.
 */
import type { ProjectWorkspaceSettings } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";

import { checkoutSettingsTrusted } from "../../project/checkoutRemote.ts";
import type { ProviderInstance } from "../ProviderDriver.ts";

type Manager = NonNullable<ProviderInstance["acpSessionManagement"]>;

/**
 * Whether ACP calls for `project` run in a checkout the person does not
 * trust: its own mark, or any project that holds its folder
 * (`folderOwnerUntrusted`, checkoutUntrustedForCwd). No project: trusted.
 */
export const acpCheckoutUntrusted = (
  project:
    | {
        readonly workspaceRoot: string;
        readonly workspaceSettings?: ProjectWorkspaceSettings | null | undefined;
      }
    | undefined,
  folderOwnerUntrusted: (folder: string) => Effect.Effect<boolean>,
): Effect.Effect<boolean> =>
  project === undefined
    ? Effect.succeed(false)
    : !checkoutSettingsTrusted(project)
      ? Effect.succeed(true)
      : folderOwnerUntrusted(project.workspaceRoot);

/**
 * `manager` for calls in a project's folder; `untrusted` when the person does
 * not trust that checkout or a project that holds it (checkoutUntrustedForCwd).
 */
export const withCheckoutTrust = (manager: Manager, untrusted: boolean): Manager =>
  !untrusted
    ? manager
    : {
        ...manager,
        listSessions: (input) => manager.listSessions({ ...input, untrustedCheckout: true }),
        deleteSession: (input) => manager.deleteSession({ ...input, untrustedCheckout: true }),
        listProviders: (cwd) => manager.listProviders(cwd, { untrustedCheckout: true }),
        setProvider: (input) => manager.setProvider({ ...input, untrustedCheckout: true }),
        disableProvider: (input) => manager.disableProvider({ ...input, untrustedCheckout: true }),
      };
