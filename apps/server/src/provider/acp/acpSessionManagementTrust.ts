/**
 * ACP session management for a project's folder, told whether the person
 * trusts that checkout. Session list and delete and the provider settings
 * calls start the agent in the folder; for an untrusted checkout each call
 * carries `untrustedCheckout`, so Gemini is started as a session would be.
 * Logout runs in the server's own folder and is left alone.
 */
import type { ProjectWorkspaceSettings } from "@specweave-studio/contracts";

import { checkoutSettingsTrusted } from "../../project/checkoutRemote.ts";
import type { ProviderInstance } from "../ProviderDriver.ts";

type Manager = NonNullable<ProviderInstance["acpSessionManagement"]>;

/** `manager` for calls in `project`'s folder. No project, or a trusted one: unchanged. */
export const withCheckoutTrust = (
  manager: Manager,
  project?: {
    readonly workspaceRoot?: string | null | undefined;
    readonly workspaceSettings?: ProjectWorkspaceSettings | null | undefined;
  },
): Manager =>
  project === undefined || checkoutSettingsTrusted(project)
    ? manager
    : {
        ...manager,
        listSessions: (input) => manager.listSessions({ ...input, untrustedCheckout: true }),
        deleteSession: (input) => manager.deleteSession({ ...input, untrustedCheckout: true }),
        listProviders: (cwd) => manager.listProviders(cwd, { untrustedCheckout: true }),
        setProvider: (input) => manager.setProvider({ ...input, untrustedCheckout: true }),
        disableProvider: (input) => manager.disableProvider({ ...input, untrustedCheckout: true }),
      };
