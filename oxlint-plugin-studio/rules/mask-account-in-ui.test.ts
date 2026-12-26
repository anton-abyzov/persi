import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("studio/mask-account-in-ui", {
  filename: "apps/web/src/fixture.tsx",
});

describe("studio/mask-account-in-ui", () => {
  rule.invalid("reports an email as text", "export const a = <b>{account.email ?? 'none'}</b>;");

  rule.invalid(
    "reports an email in a label or tooltip",
    "export const b = <li title={account.email} aria-label={`Remove ${account.email}`} />;",
  );

  rule.invalid(
    "reports a login kept in a constant first",
    `
    export const Row = ({ auth }: Props) => {
      const login = auth.login?.trim();
      return <i>{login}</i>;
    };
  `,
  );

  rule.invalid(
    "reports an email put into a translated line",
    'export const line = tx("Signed in as {who}", { who: account.email });',
  );

  rule.valid(
    "allows masked text",
    `
    export const Row = ({ account, auth }: Props) => (
      <li>
        {maskedAccountText(account.email)} {maskedAccountText(auth.login)}
        <RedactedSensitiveText value={account.email} />
      </li>
    );
  `,
  );

  rule.valid(
    "allows an email that is not shown",
    `
    export const Row = ({ account }: Props) => (
      <li key={account.email}>{account.email ? <Chip email={account.email} /> : null}</li>
    );
  `,
  );

  rule.valid("allows a public login", "export const by = <i>{author.login}</i>;");
});
