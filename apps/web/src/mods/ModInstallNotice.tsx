/**
 * The notice of a `studio://install-mod` link (1627), shown over the app with
 * no thread.
 *
 * The window asks its machine to act on the link. The machine downloads the
 * mod from the catalog, checks it against the link's hash and saves it as
 * pending. What appears here is the same approval card a thread shows for a
 * proposed mod, answered through `mods.approve`: only a person's own session
 * approves, and only the hash on the card. Closing or declining the notice
 * approves nothing, and the machine then takes away the folder this link
 * wrote (never one that was there before, or one the person agreed to replace).
 */
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@specweave-studio/client-runtime/state/runtime";
import {
  type EnvironmentId,
  MOD_APPROVE_LABEL,
  type ModInstallLinkInput,
} from "@specweave-studio/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { toastManager } from "../components/ui/toast";
import { useTx } from "../i18n";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { ModApprovalCard } from "./ModApprovalCard";
import {
  type ModInstallAnswer,
  modDiscardFailedView,
  modInstallCardItem,
  modInstallView,
  type ModInstallView,
} from "./modInstallLink";

const failureText = (failure: unknown, fallback: string) =>
  failure instanceof Error && failure.message.trim().length > 0 ? failure.message : fallback;

function Hash(props: { readonly label: string; readonly value: string }) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
      <span className="shrink-0 text-muted-foreground">{props.label}</span>
      <code className="min-w-0 break-all font-mono text-foreground">{props.value}</code>
    </div>
  );
}

export function ModInstallNotice(props: {
  readonly environmentId: EnvironmentId;
  readonly slug: string;
  readonly sha256: string;
  readonly onClose: () => void;
}) {
  const { environmentId, slug, sha256, onClose } = props;
  const tx = useTx();
  const navigate = useNavigate();
  const install = useAtomCommand(serverEnvironment.installModFromLink, { reportFailure: false });
  const approveMod = useAtomCommand(serverEnvironment.approveMod, { reportFailure: false });
  const [view, setView] = useState<ModInstallView | null>(null);
  const [answer, setAnswer] = useState<ModInstallAnswer>(null);
  const [busy, setBusy] = useState(false);
  // Request ids carry letters, digits and dashes only.
  const nonce = `link-${useId().replace(/[^A-Za-z0-9]/gu, "")}`;

  const ask = async (input: ModInstallLinkInput) => {
    setBusy(true);
    try {
      const result = await install({ environmentId, input });
      if (result._tag === "Success") return modInstallView(result.value);
      if (isAtomCommandInterrupted(result)) return null;
      return modInstallView({
        status: "refused",
        message: failureText(
          squashAtomCommandFailure(result),
          "This machine could not be asked to install the mod. Nothing was saved.",
        ),
      });
    } finally {
      setBusy(false);
    }
  };

  // Not approved: the machine removes the folder when this link wrote it.
  const discard = () => void install({ environmentId, input: { slug, sha256, discard: true } });
  const discarded = useRef(false);
  const discardUnapproved = (shown: ModInstallView | null) => {
    if (shown?.kind !== "card" || !shown.created || discarded.current) return;
    discarded.current = true;
    discard();
  };

  // A message needs no decision: it is said once, and a starter is shown where it is approved.
  const show = (next: ModInstallView | null) => {
    // An answer that arrives after the person closed the notice changes
    // nothing on screen, and what it saved meanwhile is not left behind.
    if (!open.current) return discardUnapproved(next);
    if (next === null) return onClose();
    if (next.kind !== "message") return setView(next);
    toastManager.add({ type: next.tone, title: next.title, description: next.text });
    if (next.showInSettings !== undefined) {
      void navigate({ to: "/settings/mods", hash: `mod-${next.showInSettings}` });
    }
    onClose();
  };

  // Once per notice: a second run would only ask the machine the same thing again.
  const asked = useRef(false);
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    void ask({ slug, sha256 }).then(show);
  });

  const onAnswer = async (label: string): Promise<string | null> => {
    if (view?.kind !== "card") return null;
    if (label !== MOD_APPROVE_LABEL) {
      if (view.created && !discarded.current) {
        // Declined: the folder this link made goes, and the notice says what
        // became of it instead of leaving a card for a mod that is gone.
        discarded.current = true;
        const result = await install({ environmentId, input: { slug, sha256, discard: true } });
        if (result._tag === "Success") {
          show(
            result.value.status === "discarded"
              ? modInstallView(result.value)
              : modDiscardFailedView(slug),
          );
        } else if (isAtomCommandInterrupted(result)) {
          show(null);
        } else {
          // The files were saved and are still there: never "nothing was saved".
          show(modDiscardFailedView(slug));
        }
        return null;
      }
      setAnswer("declined");
      return null;
    }
    const result = await approveMod({
      environmentId,
      input: { name: view.name, sha256: view.sha256 },
    });
    if (result._tag === "Success") {
      setAnswer("approved");
      // Approved: the folder stays, however the notice is closed.
      discarded.current = true;
      return null;
    }
    if (isAtomCommandInterrupted(result)) return null;
    return failureText(squashAtomCommandFailure(result), "The mod could not be approved.");
  };

  const close = () => {
    discardUnapproved(view);
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{tx("Install a mod")}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3 text-sm">
            {view === null ? (
              <p role="status" className="text-muted-foreground">
                {tx("Checking the mod on verified-skill.com…")}
              </p>
            ) : view.kind === "card" ? (
              <>
                <p className="text-muted-foreground text-xs">
                  {tx(
                    view.saved
                      ? "Downloaded from verified-skill.com. Its files match the hash in the link. Nothing runs until you approve."
                      : "These exact files were already in your mods folder, and they match the hash in the link. Nothing runs until you approve.",
                  )}
                </p>
                <ModApprovalCard
                  item={modInstallCardItem(view, nonce, answer)}
                  environmentId={environmentId}
                  onAnswer={onAnswer}
                />
              </>
            ) : view.kind === "replace" ? (
              <>
                <p>
                  Your mods folder already holds a mod named{" "}
                  <span className="font-medium">{view.name}</span> with other contents. Nothing was
                  changed.
                </p>
                <Hash
                  label={tx("In your folder now")}
                  value={
                    view.existingSha256 === ""
                      ? tx("Not a mod that can be loaded")
                      : view.existingSha256
                  }
                />
                <Hash label={tx("From verified-skill.com")} value={view.sha256} />
                <p className="text-muted-foreground text-xs">
                  {tx(
                    "Replacing removes the files in that folder. The mod then stays off until you review and approve the new contents.",
                  )}
                </p>
              </>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          {view?.kind === "replace" ? (
            <>
              <Button variant="outline" disabled={busy} onClick={close}>
                {tx("Keep mine")}
              </Button>
              <Button
                disabled={busy}
                onClick={() => void ask({ slug, sha256, replace: view.existingSha256 }).then(show)}
              >
                {tx("Replace and review")}
              </Button>
            </>
          ) : (
            <Button variant="outline" onClick={close}>
              {tx("Close")}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
