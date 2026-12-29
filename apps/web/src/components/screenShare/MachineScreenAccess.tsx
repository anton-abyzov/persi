/**
 * Who may open another machine's screen without asking, on that machine's card, and taking one
 * device's access back from here (2101). Allowing a device again takes a person at that machine, so
 * a confirmation says that first.
 */
import type { EnvironmentId, ScreenShareAccessDevice } from "@specweave-studio/contracts";
import { deviceLongIdOfThumbprint } from "@specweave-studio/shared/deviceShortId";
import { useCallback, useEffect, useRef, useState } from "react";

import { useTx } from "../../i18n";
import { useOwnDeviceLongId } from "../devices/ownDeviceId";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import {
  accessKinds,
  accessNote,
  takeBackWords,
  type ScreenAccessAnswer,
} from "./screenAccess.logic";
import { readScreenAccess, takeScreenAccessBack } from "./screenShareBrowser";

const isOwn = (device: ScreenShareAccessDevice, own: string | null) =>
  own !== null && deviceLongIdOfThumbprint(device.thumbprint) === own;

export function MachineScreenAccessView({
  answer,
  machine,
  own,
  taking,
  onTakeBack,
}: {
  /** Undefined while the first read is under way. */
  readonly answer: ScreenAccessAnswer | undefined;
  readonly machine: string;
  /** This device's own long ID, so its row can say so. */
  readonly own: string | null;
  /** The device whose access is being taken back now. */
  readonly taking: string | null;
  readonly onTakeBack: (device: ScreenShareAccessDevice) => void;
}) {
  const tx = useTx();
  if (answer === undefined)
    return <p className="text-muted-foreground">{tx("Asking {machine}…", { machine })}</p>;
  const note = accessNote(answer);
  const devices = typeof answer === "string" ? [] : answer.devices;
  return (
    <>
      {note === null ? null : (
        <p className="text-pretty text-muted-foreground" data-screen-access-note="">
          {tx(note, { machine })}
        </p>
      )}
      {devices.length === 0 ? null : (
        <ul className="divide-y divide-border">
          {devices.map((device) => (
            <li
              key={device.thumbprint}
              className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 py-1.5"
              data-screen-access-device={device.waiting ? "waiting" : "allowed"}
            >
              <div className="min-w-40 flex-1">
                <p className="flex min-w-0 items-baseline gap-1.5">
                  <span className="truncate text-foreground">{device.label}</span>
                  <span className="font-mono text-muted-foreground">{device.shortId}</span>
                  {isOwn(device, own) ? (
                    <Badge variant="outline" size="sm">
                      {tx("This device")}
                    </Badge>
                  ) : null}
                </p>
                <p className="text-muted-foreground">
                  {device.waiting
                    ? tx("Refused. Waiting for {machine} to delete its permissions.", { machine })
                    : accessKinds(device)
                        .map((kind) => tx(kind))
                        .join(", ")}
                </p>
              </div>
              <Button
                size="xs"
                variant="outline"
                disabled={taking !== null}
                aria-label={tx("Take back the access of {device}", { device: device.label })}
                onClick={() => onTakeBack(device)}
                data-screen-access-take-back=""
              >
                {device.waiting ? tx("Try again") : tx("Take back")}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function MachineScreenAccess({
  environmentId,
  machine,
}: {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
}) {
  const tx = useTx();
  const own = useOwnDeviceLongId();
  const [open, setOpen] = useState(false);
  const [answer, setAnswer] = useState<ScreenAccessAnswer>();
  // Kept while the dialog closes, so its words do not change on the way out.
  const [asked, setAsked] = useState<ScreenShareAccessDevice | null>(null);
  const [asking, setAsking] = useState(false);
  const [taking, setTaking] = useState<string | null>(null);
  // Only the newest read counts: an older one may be from before a take-back.
  const reads = useRef(0);
  const read = useCallback(() => {
    const mine = ++reads.current;
    void readScreenAccess(environmentId)
      .catch(() => "unreachable" as const)
      .then((next) => {
        if (mine === reads.current) setAnswer(next);
      });
  }, [environmentId]);
  useEffect(() => {
    if (!open) return;
    read();
    return () => {
      reads.current += 1;
    };
  }, [open, read]);

  const takeBack = (device: ScreenShareAccessDevice) => {
    setAsking(false);
    setTaking(device.thumbprint);
    void takeScreenAccessBack(environmentId, device.thumbprint)
      .catch(() => "unreachable" as const)
      .then((result) => {
        const words = takeBackWords(result);
        const names = { machine, device: device.label };
        toastManager.add({
          type: words.kind,
          title: tx(words.title),
          description: tx(words.detail, names),
        });
        setTaking(null);
        read();
      });
  };

  return (
    <details
      className="text-xs"
      onToggle={(event) => setOpen(event.currentTarget.open)}
      data-screen-access=""
    >
      <summary className="cursor-pointer text-foreground/80">
        {tx("Devices that may open this screen")}
      </summary>
      <div className="mt-1 flex flex-col gap-1 pl-3.5">
        {open ? (
          <MachineScreenAccessView
            answer={answer}
            machine={machine}
            own={own}
            taking={taking}
            onTakeBack={(device) => {
              setAsked(device);
              setAsking(true);
            }}
          />
        ) : null}
      </div>
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {tx("Take back the access of {device}?", { device: asked?.label ?? "" })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {asked !== null && isOwn(asked, own)
                ? tx(
                    "This is the device you are using. It can no longer open the screen of {machine}. Only a person at {machine} can allow it again.",
                    { machine },
                  )
                : tx(
                    "It can no longer view, control or unlock {machine}, and an open view ends. Only a person at {machine} can allow it again.",
                    { machine },
                  )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              {tx("Cancel")}
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => (asked === null ? undefined : takeBack(asked))}
              data-screen-access-confirm=""
            >
              {tx("Take back")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </details>
  );
}
