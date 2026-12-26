import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@specweave-studio/client-runtime/state/runtime";
import { threadRuntimeCanArchive } from "@specweave-studio/client-runtime/state/models";
import type { ScopedThreadRef } from "@specweave-studio/contracts";
import { useEffect, useState } from "react";
import { create } from "zustand";

import { useProject, useThreadShell } from "../state/entities";
import { useEnvironment } from "../state/environments";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useMachineNicknames } from "../studio/machineNickname";
import { useHostOffline } from "../studio/unreachableHosts";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { stackedThreadToast, toastManager } from "./ui/toast";

type Request = { readonly threadRef: ScopedThreadRef; readonly resolve: () => void };
const useRequest = create<{ request: Request | null }>(() => ({ request: null }));

/** Opens "Move to Chats" for a project's thread. Resolves when the dialog closes. */
export function requestMoveToChats(threadRef: ScopedThreadRef): Promise<void> {
  useRequest.getState().request?.resolve();
  return new Promise((resolve) => useRequest.setState({ request: { threadRef, resolve } }));
}

function finish() {
  const request = useRequest.getState().request;
  useRequest.setState({ request: null });
  request?.resolve();
}

export function MoveToChatsDialogHost() {
  const request = useRequest((state) => state.request);
  useEffect(() => () => finish(), []);
  return request ? (
    <MoveToChatsDialog
      key={`${request.threadRef.environmentId}:${request.threadRef.threadId}`}
      threadRef={request.threadRef}
    />
  ) : null;
}

export function MoveToChatsDialog({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const thread = useThreadShell(threadRef);
  const project = useProject(
    thread === null
      ? null
      : { environmentId: threadRef.environmentId, projectId: thread.projectId },
  );
  const offline = useHostOffline(threadRef.environmentId);
  const environment = useEnvironment(threadRef.environmentId);
  const machine = useMachineNicknames()(threadRef.environmentId, environment?.label ?? null);
  const moveToChats = useOrchestrationCommand(threadEnvironment.moveToChats, {
    reportFailure: false,
  });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (thread === null) return null;
  const projectTitle = project?.title ?? "its project";
  const working = !threadRuntimeCanArchive(thread.runtime);
  const blocked = offline
    ? `${machine} is offline and nothing has changed. Move this thread when ${machine} is back.`
    : working
      ? "This thread is still working. Wait for it to finish or stop it, then move it."
      : null;

  const submit = async () => {
    setSubmitting(true);
    setError(null);
    // Every attempt is a new command: a refused one would only repeat its refusal.
    const result = await moveToChats({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });
    setSubmitting(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? failure.message : "The thread could not be moved.");
      return;
    }
    finish();
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: "Moved to Chats",
        description: "It keeps its conversation and folder.",
      }),
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !submitting) finish();
      }}
    >
      <DialogPopup className="sm:max-w-lg" data-move-to-chats="">
        <DialogHeader>
          <DialogTitle>Move to Chats</DialogTitle>
          <DialogDescription>
            {`"${thread.title}" leaves ${projectTitle} and becomes a chat without a project. It keeps its conversation, its folder and its subagents.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <ul className="list-disc space-y-1 ps-5 text-xs text-muted-foreground">
              <li>
                {`It is listed only in Chats. ${projectTitle}'s goal, instructions, memory and knowledge no longer reach it.`}
              </li>
              <li>
                {`What it already read stays in the conversation, and its files stay in the folder it works in now. Reports it saved stay with ${projectTitle}.`}
              </li>
              <li>
                {`You can move it back to ${projectTitle} later, and it goes on as the same thread. In any other project it starts over.`}
              </li>
            </ul>
            {(blocked ?? error) ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {blocked ?? error}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={submitting} onClick={() => finish()}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={submitting || blocked !== null}
            onClick={() => void submit()}
          >
            {submitting ? "Moving…" : "Move to Chats"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
