// @vitest-environment jsdom
import { ProviderDriverKind, ProviderInstanceId } from "@specweave-studio/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useLocation: () => "",
}));
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => null,
  useEnvironment: () => null,
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set(),
}));
vi.mock("../../hooks/useSettings", () => ({
  PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE: "",
  usePrimarySettingsAvailable: () => true,
}));
vi.mock("../ui/toast", () => ({ toastManager: { add: vi.fn() }, stackedThreadToast: vi.fn() }));
vi.mock("./SettingsScopeContext", () => ({ useOptionalSettingsScope: () => null }));
vi.mock("./SettingsScopeSentence", () => ({ SettingsScopeSentence: () => null }));
vi.mock("./useScopedSettings", () => ({
  useClearScopedSettings: () => vi.fn(),
  useClearProjectOverrides: () => vi.fn(),
}));
vi.mock("./AcpSessionManagementSection", () => ({ AcpSessionManagementSection: () => null }));
vi.mock("./ProviderModelsSection", () => ({ ProviderModelsSection: () => null }));

import { ProviderInstanceCard } from "./ProviderInstanceCard";
import { getDriverOption } from "./providerDriverMeta";

const driver = ProviderDriverKind.make("claudeAgent");

function renderCard(readOnly: boolean) {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(
    <ProviderInstanceCard
      instanceId={ProviderInstanceId.make("claude_work")}
      instance={{
        driver,
        config: {},
        environment: [{ name: "EXAMPLE_FLAG", value: "on", sensitive: false }],
      }}
      driverOption={getDriverOption(driver)}
      liveProvider={undefined}
      mode="editor"
      readOnly={readOnly}
      onUpdate={() => undefined}
      hiddenModels={[]}
      favoriteModels={[]}
      modelOrder={[]}
      onHiddenModelsChange={() => undefined}
      onFavoriteModelsChange={() => undefined}
      onModelOrderChange={() => undefined}
    />,
  );
  return host;
}

it.each(["runtime", "environment"])(
  "lets a read-only viewer open the %s section but not edit it",
  (section) => {
    const locks = (readOnly: boolean) => {
      const details = renderCard(readOnly).querySelector(
        `#provider-instance-claude_work-${section}`,
      )!;
      const fields = [...details.querySelectorAll("input")];
      expect(fields.length).toBeGreaterThan(0);
      return {
        summary: details.querySelector("summary")!.closest("[inert]") !== null,
        fields: [...new Set(fields.map((field) => field.closest("[inert]") !== null))],
      };
    };
    expect(locks(true)).toEqual({ summary: false, fields: [true] });
    expect(locks(false)).toEqual({ summary: false, fields: [false] });
  },
);
