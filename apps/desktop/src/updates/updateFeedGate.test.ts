import { describe, expect, it } from "vite-plus/test";

import { getAutoUpdateDisabledReason } from "./updateFeedGate.ts";

const packaged = {
  isDevelopment: false,
  isPackaged: true,
  platform: "darwin" as const,
  isDebPackage: false,
  disabledByEnv: false,
  hasUpdateFeedConfig: true,
};

describe("getAutoUpdateDisabledReason", () => {
  it("lets a packaged build update itself", () => {
    expect(getAutoUpdateDisabledReason(packaged)).toBeNull();
  });

  it("sends an extra account to the first account, never to the setting that turns it off", () => {
    // The hub turns updates off in every extra account's process with that setting.
    const reason = getAutoUpdateDisabledReason({
      ...packaged,
      disabledByEnv: true,
      extraAccount: true,
    });
    expect(reason).toContain("first account");
    expect(reason).not.toContain("SPECWITHCODE_DISABLE_AUTO_UPDATE");
  });
});
