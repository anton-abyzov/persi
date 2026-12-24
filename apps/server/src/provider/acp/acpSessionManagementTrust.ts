/**
 * ACP session management for a project's folder, told whether the person
 * trusts that checkout. Session list and delete and the provider settings
 * calls start the agent in the folder; for an untrusted checkout each call
 * carries `untrustedCheckout`, so Gemini is started as a session would be.
 * Logout runs in the server's own folder and is left alone.
 */
import {
  type ProjectWorkspaceSettings,
  projectTrustsCheckoutSettings,
} from "@specweave-studio/contracts";

import type { ProviderInstance } from "../ProviderDriver.ts";

type Manager = NonNullable<ProviderInstance["acpSessionManagement"]>;

/** `manager` for calls in `project`'s folder. No project, or a trusted one: unchanged. */
export const withCheckoutTrust = (
  manager: Manager,
  project?: { readonly workspaceSettings?: ProjectWorkspaceSettings | null | undefined },
): Manager =>
  project === undefined || projectTrustsCheckoutSettings(project.workspaceSettings)
    ? manager
    : {
        ...manager,
        listSessions: (input) => manager.listSessions({ ...input, untrustedCheckout: true }),
        deleteSession: (input) => manager.deleteSession({ ...input, untrustedCheckout: true }),
        listProviders: (cwd) => manager.listProviders(cwd, { untrustedCheckout: true }),
        setProvider: (input) => manager.setProvider({ ...input, untrustedCheckout: true }),
        disableProvider: (input) => manager.disableProvider({ ...input, untrustedCheckout: true }),
      };
