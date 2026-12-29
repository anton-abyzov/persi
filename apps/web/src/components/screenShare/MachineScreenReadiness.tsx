/**
 * Another machine's screen sharing readiness on its card (1519): what it still
 * needs before this device can view and control it, as steps for the person
 * at that machine, and "Remind me on <machine>", which leaves a reminder in
 * Persi there and says what became of it (2081). Nothing here can grant or turn anything on: only a person at that
 * machine can.
 */
import type { EnvironmentId } from "@specweave-studio/contracts";
import { useEffect, useState } from "react";

import { readExpiry } from "./screenShareExpiry";
import { readStoredBrowserDpopKey } from "../../cloud/dpop";
import * as Effect from "effect/Effect";
import { useTx, useT, useLocale } from "../../i18n";
import { useServerConfigs } from "../../state/entities";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { MachineScreenAccess } from "./MachineScreenAccess";
import { askMachineToSetUp } from "./screenShareBrowser";
import {
  askSetupWords,
  askStateLine,
  askTime,
  CANNOT_VIEW,
  machineReadinessModel,
  type MachineReadinessAnswer,
  readinessWithoutAsking,
} from "./screenShareReadiness.logic";
import { useMachineReadiness } from "./useMachineReadiness";

const DOT = {
  ready: "bg-success",
  missing: "bg-warning",
  unknown: "bg-muted-foreground/50",
} as const;

export function MachineScreenReadinessView({
  answer,
  machine,
  os,
  readAt = 0,
  asking,
  onAsk,
}: {
  /** Undefined while the first read is under way. */
  readonly answer: MachineReadinessAnswer | undefined;
  readonly machine: string;
  /** The machine's system, for when its answer names none. */
  readonly os?: string | undefined;
  /** When `answer` was read, in epoch milliseconds: decides whether an ask was today. */
  readonly readAt?: number;
  readonly asking: boolean;
  readonly onAsk: () => void;
}) {
  const tx = useTx();
  if (answer === undefined) return null;
  const model = machineReadinessModel(answer, machine, os);
  const asked =
    model.tone === "missing" ? askStateLine(answer, machine, (at) => askTime(at, readAt)) : null;
  return (
    <div className="flex min-w-0 flex-col gap-1 text-xs" data-screen-share-readiness={model.tone}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${DOT[model.tone]}`} />
        {/* Takes the free width, so the button ends where Stop and Extend do above it. */}
        <span className="min-w-40 flex-1 text-foreground/80">
          {model.summary.text === CANNOT_VIEW ? null : `${tx("Screen sharing:")} `}
          {tx(model.summary.text, model.summary.params)}
        </span>
        {model.askable ? (
          <Button
            size="xs"
            variant="outline"
            disabled={asking}
            onClick={onAsk}
            data-screen-share-ask-setup=""
          >
            {tx("Remind me on {machine}", { machine })}
          </Button>
        ) : null}
      </div>
      {model.lines.length > 0 ? (
        <p className="pl-3.5 text-muted-foreground" data-screen-share-missing="">
          {model.lines.map((line) => tx(line.text, line.params)).join(" ")}
        </p>
      ) : null}
      {model.steps.length > 1 ? (
        <ol
          className="list-decimal space-y-0.5 pl-6 text-muted-foreground"
          data-screen-share-steps=""
        >
          {model.steps.map((step) => (
            <li key={step.text}>{tx(step.text, step.params)}</li>
          ))}
        </ol>
      ) : null}
      {asked === null ? null : (
        <p
          className="flex flex-col pl-3.5 text-muted-foreground"
          data-screen-share-ask-state={asked.state}
        >
          <span className="text-foreground/80">{tx(asked.title.text, asked.title.params)}</span>
          <span>{tx(asked.description.text, asked.description.params)}</span>
        </p>
      )}
    </div>
  );
}

export function MachineScreenReadiness({
  environmentId,
  name,
}: {
  readonly environmentId: EnvironmentId;
  /** The machine's name, as its card shows it. */
  readonly name: string;
}) {
  const tx = useTx();
  const configs = useServerConfigs();
  // true: a Mac, or a Linux machine whose screen service is on (2018). false: Linux with it off,
  // or a system that cannot share (AC-25). Absent: an app from before screen sharing, which
  // needs an update on a Mac and on Linux.
  const environment = configs.get(environmentId)?.environment;
  const capability = environment?.capabilities;
  const shares = capability?.screenShare === true;
  const { connected, answer, readAt, refresh } = useMachineReadiness(environmentId, {
    enabled: shares,
  });
  const [asking, setAsking] = useState(false);

  if (!shares) {
    if (capability === undefined || !connected) return null;
    const known = environment === undefined ? "old" : readinessWithoutAsking(environment);
    return (
      <MachineScreenReadinessView
        answer={known}
        machine={name}
        os={environment?.platform.os}
        asking={false}
        onAsk={() => {}}
      />
    );
  }
  const ask = () => {
    setAsking(true);
    void askMachineToSetUp(environmentId)
      .catch(() => "unreachable" as const)
      .then((result) => {
        const words = askSetupWords(result, name);
        toastManager.add({
          type: words.kind,
          title: tx(words.title.text, words.title.params),
          ...(words.description === undefined
            ? {}
            : { description: tx(words.description.text, words.description.params) }),
        });
        setAsking(false);
        // The card shows where the ask stands.
        refresh();
      });
  };
  return (
    <>
      {/* The card already says it when this window is not connected to the machine. */}
      {connected ? (
        <MachineScreenReadinessView
          answer={answer}
          machine={name}
          os={environment?.platform.os}
          readAt={readAt}
          asking={asking}
          onAsk={ask}
        />
      ) : null}
      {/* 2101: also while that machine's app is closed: its server refuses the device then. */}
      {connected && answer !== undefined && typeof answer !== "string" ? (
        <MachineScreenAccess
          key={`access:${environmentId}`}
          environmentId={environmentId}
          machine={name}
        />
      ) : null}
      {answer !== "refused" && (
        <LastExpiry key={environmentId} environmentId={environmentId} machine={name} />
      )}
    </>
  );
}

function LastExpiry({ environmentId, machine }: { environmentId: EnvironmentId; machine: string }) {
  const t = useT();
  const locale = useLocale();
  const [expiry, setExpiry] = useState<ReturnType<typeof readExpiry>>(null);
  useEffect(() => {
    if (!window.desktopBridge?.screenShare) return;
    let generation = 0;
    const refresh = () => {
      const current = ++generation;
      void Effect.runPromise(readStoredBrowserDpopKey())
        .catch(() => null)
        .then((device) => {
          if (current === generation)
            setExpiry(device ? readExpiry(environmentId, device.thumbprint, Date.now()) : null);
        });
    };
    refresh();
    const timer = setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    return () => {
      generation++;
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [environmentId]);
  if (!expiry) return null;
  const date = (ms: number) =>
    new Date(ms).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
  return (
    <p
      className={expiry.warn ? "text-xs text-warning-foreground" : "text-xs text-muted-foreground"}
    >
      {t("Remote unlock of {machine} works until {date}", { machine, date: date(expiry.until) })}{" "}
      {expiry.warn && t("Less than 7 days left.")}{" "}
      {t("Last checked {date}", { date: date(expiry.checked) })}
    </p>
  );
}
