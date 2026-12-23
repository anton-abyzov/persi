import { type AccountSwitchOutcome, getAccountSwitcher } from "../../cloud/accountSwitcher";
import { txNow } from "../../i18n";
import { toastManager } from "../ui/toast";

function reportOutcome(outcome: AccountSwitchOutcome): void {
  if (outcome === "ok") return;
  toastManager.add({
    type: "error",
    title: txNow("Could not switch accounts"),
    description:
      outcome === "full"
        ? txNow("Up to five accounts. Remove one to add another.")
        : outcome === "not-found"
          ? txNow("That account is no longer on the list.")
          : txNow("The other account did not open. This window stays as it is."),
  });
}

export const reportFailure = (cause: unknown) =>
  toastManager.add({
    type: "error",
    title: txNow("Could not switch accounts"),
    description: cause instanceof Error ? cause.message : txNow("Try again in a moment."),
  });

/** Switches to an account; failures say so in a toast. */
export function switchToAccount(accountId: string): void {
  void getAccountSwitcher()?.switchTo(accountId).then(reportOutcome, reportFailure);
}

/** Opens "Add account"; failures say so in a toast. */
export function addAccount(): void {
  void getAccountSwitcher()?.add().then(reportOutcome, reportFailure);
}
