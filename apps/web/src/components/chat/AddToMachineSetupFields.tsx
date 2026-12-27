import { useId, useState } from "react";
import type {
  EnvironmentId,
  FolderCopyOffer,
  FolderCopySourceSummary,
} from "@specweave-studio/contracts";

import { useTx } from "../../i18n";
import { renderRich } from "../../i18n/rich";
import {
  IGNORED_FILES_NOTE,
  type CloneProtocol,
  type cloneUrlsFor,
  type destinationPlan,
} from "~/studio/addToMachine";
import { RemoteFolderBrowser } from "../studio/RemoteFolderBrowser";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Radio, RadioGroup } from "../ui/radio-group";

export type AddToMachineScan =
  | { readonly state: "scanning" }
  | {
      readonly state: "ready";
      readonly offer: FolderCopyOffer;
      readonly summary: FolderCopySourceSummary;
    }
  | { readonly state: "failed"; readonly message: string };

export function AddToMachineSetupFields(props: {
  readonly destName: string;
  /** The machine the clone goes to: Browse lists its folders. */
  readonly destination: EnvironmentId;
  /** The project's folder here; its name ends the path a browsed parent gives. */
  readonly sourceFolder: string;
  readonly sourceName: string;
  readonly urls: ReturnType<typeof cloneUrlsFor>;
  readonly protocol: CloneProtocol;
  readonly onProtocolChange: (protocol: CloneProtocol) => void;
  readonly remoteUrl: string;
  readonly folder: string;
  readonly onFolderChange: (folder: string) => void;
  readonly onBrowsePicked?: (picked: string) => void;
  readonly disabled: boolean;
  readonly inspectionError: string | null;
  readonly plan: ReturnType<typeof destinationPlan> | null;
  /** False when the reason is shown below the fields. */
  readonly canLink: boolean;
  readonly copyIgnored: boolean;
  readonly onCopyIgnoredChange: (on: boolean) => void;
  readonly scan: AddToMachineScan;
}) {
  const tx = useTx();
  const folderId = useId();
  const { urls, plan, destName } = props;
  const [browsing, setBrowsing] = useState(false);
  const folderName =
    props.sourceFolder
      .replace(/[\\/]+$/u, "")
      .split(/[\\/]/u)
      .pop() || "project";
  // The clone makes its own folder: a browsed folder is where it goes, under the project's name.
  const browseStart =
    props.folder.replace(/[\\/]+[^\\/]*$/u, "") || (props.folder.startsWith("/") ? "/" : "~/");
  return (
    <>
      <div className="space-y-1.5 text-sm" data-slot="add-url">
        {urls.ssh && urls.https ? (
          <RadioGroup
            aria-label={tx("Clone with")}
            value={props.protocol}
            onValueChange={(value) => props.onProtocolChange(value as CloneProtocol)}
            className="flex-row flex-wrap"
          >
            <label className="flex cursor-pointer items-center gap-2">
              {renderRich(tx("{radio}Clone over SSH"), {
                radio: <Radio value="ssh" disabled={props.disabled} />,
              })}
            </label>
            <label className="flex cursor-pointer items-center gap-2">
              <Radio value="https" disabled={props.disabled} />
              HTTPS
            </label>
          </RadioGroup>
        ) : (
          <p className="font-medium">{tx("Clone from")}</p>
        )}
        <p className="wrap-anywhere font-mono text-muted-foreground text-xs">{props.remoteUrl}</p>
      </div>

      <div className="grid gap-1.5">
        <Label htmlFor={folderId}>
          {renderRich(tx("Folder on {destName}"), { destName: destName })}
        </Label>
        <div className="flex gap-2">
          <Input
            id={folderId}
            value={props.folder}
            autoComplete="off"
            spellCheck={false}
            disabled={props.disabled}
            onChange={(event) => props.onFolderChange(event.target.value)}
          />
          <Button
            variant="outline"
            disabled={props.disabled}
            aria-expanded={browsing}
            data-slot="add-browse"
            onClick={() => setBrowsing((value) => !value)}
          >
            {tx("Browse…")}
          </Button>
        </div>
        {browsing && (
          <RemoteFolderBrowser
            machine={props.destination}
            start={browseStart}
            disabled={props.disabled}
            onPick={(picked) => {
              props.onFolderChange(
                `${picked.replace(/[\\/]+$/u, "")}${picked.includes("\\") && !picked.includes("/") ? "\\" : "/"}${folderName}`,
              );
              props.onBrowsePicked?.(picked);
            }}
          />
        )}
        {props.inspectionError && (
          <p role="alert" className="wrap-anywhere text-destructive-foreground text-xs">
            {props.inspectionError}
          </p>
        )}
        {plan?.kind === "refuse" && (
          <div className="flex flex-wrap items-center gap-2 text-xs" data-slot="add-refuse">
            <p role="alert" className="text-destructive-foreground">
              {plan.reason}
            </p>
            <Button
              size="xs"
              variant="outline"
              disabled={props.disabled}
              onClick={() => props.onFolderChange(plan.suggestion)}
            >
              {renderRich(tx("Use {suggestion}"), { suggestion: plan.suggestion })}
            </Button>
          </div>
        )}
        {plan?.kind === "consolidate" && (
          <p className="text-muted-foreground text-xs" data-slot="add-consolidate">
            {props.canLink
              ? `That folder is already a checkout of this repository. Link and consolidate brings your changes from ${props.sourceName} into it, shows you a preview first, and can be undone.`
              : `That folder is already a checkout of this repository.`}
          </p>
        )}
      </div>

      <div className="space-y-1 text-sm">
        <label className="flex cursor-pointer items-center gap-2">
          {renderRich(tx("{checkbox}Copy ignored files"), {
            checkbox: (
              <Checkbox
                checked={props.copyIgnored}
                disabled={props.disabled || props.scan.state === "failed"}
                onCheckedChange={(checked) => props.onCopyIgnoredChange(checked === true)}
              />
            ),
          })}
        </label>
        <p className="ps-6 text-muted-foreground text-xs">{IGNORED_FILES_NOTE}</p>
      </div>

      {props.scan.state === "scanning" && (
        <p role="status" className="text-muted-foreground text-xs">
          {renderRich(tx("Looking for secret files on {sourceName}…"), {
            sourceName: props.sourceName,
          })}
        </p>
      )}
      {props.scan.state === "failed" && (
        <p role="alert" className="wrap-anywhere text-destructive-foreground text-xs">
          {renderRich(tx("{message} Cloning still works; only extra files can't be copied."), {
            message: props.scan.message,
          })}
        </p>
      )}
    </>
  );
}
