/**
 * The alert for a worker on another machine that asks the person while its
 * thread is not loaded here (1864). Once the thread is loaded, its own alert
 * takes over: both use one event key, so whichever comes first is the only one.
 *
 * It follows the project that started the worker: that project's notification
 * level, "Projects on this machine", the device its machine picks, and the hold
 * while a person is at that machine (1436).
 */
import type { RemoteAskAlert } from "@specweave-studio/client-runtime/state/projectAttention";
import { liveShellThreads } from "@specweave-studio/client-runtime/state/shell";
import {
  projectDisplayTitle,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@specweave-studio/contracts";
import { isPersonalAssistantProject } from "@specweave-studio/shared/personalAssistant";
import { runtimeRequestFamilyId } from "@specweave-studio/shared/projectAttention";
import {
  projectAlertAllowed,
  projectNotificationLevel,
} from "@specweave-studio/shared/projectNotifications";
import { useAtomValue } from "@effect/atom-react";
import { MessageCircleQuestionIcon, ShieldQuestionIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import type { AlertToastRegistry } from "../alertToasts";
import {
  useActiveNotificationThread,
  useOnScreenProjects,
} from "../hooks/useActiveNotificationThread";
import { useOpenChat } from "../hooks/useOpenChat";
import { getClientSettings, useClientSettings } from "../hooks/useSettings";
import {
  backgroundActivityClientId,
  interactedRecentlyHere,
} from "../lib/backgroundActivityReporter";
import { notificationsConnected, useNotificationsConnected } from "../notificationConnection";
import {
  recordNotificationDelivery,
  type NotificationDeliveryOutcome,
} from "../notificationDeliveryRecord";
import { deliverNotificationOnce } from "../notificationHistory";
import { heldAlertBadges, OWNER_HOLD_RECHECK_MS, readOwnerHold } from "../notificationOwnerHold";
import { projectAlertsAllowedHere } from "../notificationProjectScope";
import {
  decideNotificationDelivery,
  ownerMachineReachable,
  readNotificationTarget,
} from "../notificationTarget";
import { useProjects } from "../state/entities";
import {
  useEnvironmentIds,
  usePrimaryEnvironmentId,
  useUnreachableEnvironmentIds,
} from "../state/environments";
import { environmentShell } from "../state/shell";
import { ActionMachineName, actionMachineAt, onMachineText } from "../studio/actionMachine";
import { paneWords } from "../studio/assistantTerms";
import { useMachineIdentities } from "../studio/machineIdentity";
import { useRemoteAskAlerts } from "../studio/remoteAskAlerts";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  isNotificationOwner,
  playNotificationSound,
} from "../threadNotifications";
import { alertQuestion, alertThreadLabel } from "./threadAlertText";
import type { OnNotification, ShownNotification } from "./ThreadNotificationCoordinator";
import { toastManager } from "./ui/toast";

/** The desktop bridge accepts notification titles up to 256 characters. */
const SYSTEM_TITLE_MAX_LENGTH = 256;
/** How soon an alert nothing could show yet is tried again. */
const RETRY_MS = 30_000;

interface AlertSinks {
  readonly onNotification: OnNotification;
  readonly onWithdraw: (tag: string, actionKey?: string | null) => void;
  readonly alertToasts: AlertToastRegistry;
}

/** The key the thread's own alert would have (see EnvironmentNotifications). */
function eventKeyOf(ask: RemoteAskAlert): string {
  const { action } = ask;
  return JSON.stringify([
    ask.environmentId,
    action?.projectId ?? "",
    ask.threadId,
    "action",
    action === null
      ? `waiting:${ask.since}`
      : action.reason === "message"
        ? action.key
        : `${action.reason}:${runtimeRequestFamilyId(action.requestId ?? "")}`,
  ]);
}

/** What the alert says: in the app's toast, and as the system notification's body. */
function wordsOf(ask: RemoteAskAlert): { readonly title: string; readonly body: string } {
  switch (ask.action?.reason) {
    case "approval":
      return { title: "Approval needed", body: "Waiting for your approval" };
    case "signin":
      return { title: "Sign-in needed", body: "Sign in to continue" };
    case undefined:
      return { title: "Needs you", body: "Waiting for you" };
    default:
      return { title: "Input needed", body: "Waiting for your answer" };
  }
}

export function RemoteAskNotifications(sinks: AlertSinks) {
  return useRemoteAskAlerts().map((ask) => (
    <RemoteAskNotification key={`${ask.environmentId}:${ask.threadId}`} ask={ask} {...sinks} />
  ));
}

function RemoteAskNotification({
  ask,
  onNotification,
  onWithdraw,
  alertToasts,
}: AlertSinks & { readonly ask: RemoteAskAlert }) {
  const environmentId = ask.environmentId as EnvironmentId;
  const threadId = ask.threadId as ThreadId;
  const serving = ask.launchedIn.environmentId as EnvironmentId;
  const loaded = useAtomValue(
    environmentShell.stateValueAtom(environmentId),
    useCallback(
      (shell: Parameters<typeof liveShellThreads>[0]) =>
        liveShellThreads(shell)?.some((thread) => thread.id === threadId) ?? false,
      [threadId],
    ),
  );
  const project = useProjects().find(
    (candidate) => candidate.environmentId === serving && candidate.id === ask.launchedIn.projectId,
  );
  const latest = {
    ask,
    loaded,
    project,
    connected: useNotificationsConnected(),
    mode: useClientSettings((settings) => settings.notificationMode),
    inApp: useClientSettings((settings) => settings.inAppNotificationsEnabled),
    inputAlerts: useClientSettings((settings) => settings.inputNeededAlertsEnabled === true),
    ownEnvironmentId: usePrimaryEnvironmentId(),
    knownEnvironmentIds: useEnvironmentIds(),
    unreachableEnvironmentIds: useUnreachableEnvironmentIds(),
    identityOf: useMachineIdentities(),
    activeThread: useActiveNotificationThread(),
    onScreenProjects: useOnScreenProjects(),
    openChat: useOpenChat(),
  };
  const now = useRef(latest);
  useLayoutEffect(() => {
    now.current = latest;
  });
  const mounted = useRef(true);
  const held = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  /** The asks whose sound played, so a retry stays silent. */
  const sounded = useRef(new Set<string>());
  useEffect(() => {
    mounted.current = true;
    const timers = held.current;
    return () => {
      mounted.current = false;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const eventKey = eventKeyOf(ask);
  const actionKey = ask.action?.key ?? eventKey;
  // The tag of the thread's own alert, so the two never stand side by side.
  const tag = `${environmentId}:${threadId}`;
  // Answered, or another ask took its place: its toast and notification go.
  useEffect(() => () => onWithdraw(tag, actionKey), [actionKey, onWithdraw, tag]);

  const [attempt, setAttempt] = useState(0);
  const level = projectNotificationLevel(project ?? null);
  const ready = ask.certain && !loaded;
  useEffect(() => {
    if (!ready || held.current.has(eventKey)) return;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let over = false;
    /** Whether the ask still stands and is still this component's to raise. */
    const stands = () =>
      mounted.current &&
      isNotificationOwner() &&
      now.current.ask.certain &&
      !now.current.loaded &&
      eventKeyOf(now.current.ask) === eventKey &&
      // A request reaches the person at every level but "none".
      projectAlertAllowed(projectNotificationLevel(now.current.project ?? null), {
        delegated: true,
        needsYou: true,
      });
    const deliver = async (phase: "first" | "recheck"): Promise<boolean> => {
      if (!stands() || (phase === "first" && held.current.has(eventKey))) return false;
      const recheckAt = Date.now() + OWNER_HOLD_RECHECK_MS;
      const ownerReachable = () =>
        ownerMachineReachable(
          serving,
          now.current.knownEnvironmentIds,
          now.current.unreachableEnvironmentIds,
        );
      const focused = () => document.visibilityState === "visible" && document.hasFocus();
      const badge = () =>
        onNotification(tag, { environmentId: serving, actionKey, close: () => undefined });
      const systemAllowed = () =>
        notificationsConnected() &&
        (hasDesktopNotifications(now.current.mode) || now.current.inputAlerts);
      // The machine that started the worker owns its ask, as it owns the count.
      const hold = await readOwnerHold({
        ownEnvironmentId: now.current.ownEnvironmentId,
        ownerMachineId: serving,
        ownerReachable: ownerReachable(),
        recheck: phase === "recheck",
      });
      if (!stands()) return false;
      const read =
        hold.ownerRead ?? (await readNotificationTarget(serving, Date.now(), phase === "recheck"));
      if (!stands()) return false;
      const { ownEnvironmentId } = now.current;
      const record = (outcome: NotificationDeliveryOutcome, why: string) =>
        recordNotificationDelivery({
          machine: ownEnvironmentId,
          servingMachine: serving,
          threadId,
          kind: `remote-ask:${now.current.ask.action?.reason ?? "waiting"}`,
          focused: focused(),
          openThread: false,
          ownerMachine: serving,
          targetClientId: read.status === "known" ? (read.target?.clientId ?? null) : null,
          targetReason: read.status === "known" ? (read.target?.reason ?? null) : null,
          ownerInUse: read.ownerInUse ?? null,
          holdWhy: hold.why,
          phase,
          outcome,
          why,
        });
      if (hold.hold) {
        const badged =
          phase === "first" &&
          !focused() &&
          systemAllowed() &&
          heldAlertBadges({
            read,
            ownClientId: backgroundActivityClientId(),
            ownEnvironmentId,
            ownerMachineId: serving,
            ownerReachable: ownerReachable(),
          });
        if (badged) badge();
        record("held-back", phase === "recheck" ? "owner-still-in-use" : "owner-in-use");
        if (phase === "recheck") return true;
        held.current.set(
          eventKey,
          setTimeout(
            () => {
              held.current.delete(eventKey);
              let done = true;
              void deliverNotificationOnce(eventKey, async () => {
                done = await deliver("recheck");
                return done;
              }).finally(() => {
                if (!done && mounted.current)
                  held.current.set(
                    eventKey,
                    setTimeout(() => {
                      held.current.delete(eventKey);
                      setAttempt((count) => count + 1);
                    }, RETRY_MS),
                  );
              });
            },
            Math.max(0, recheckAt - Date.now()),
          ),
        );
        return false;
      }
      const delivery = decideNotificationDelivery({
        read,
        ownClientId: backgroundActivityClientId(),
        ownEnvironmentId,
        servingEnvironmentId: serving,
        ownerMachineId: serving,
        ownerReachable: ownerReachable(),
        ownerRead: ownEnvironmentId === serving ? read : undefined,
      });
      const inApp = focused();
      if (!inApp && delivery !== "post") {
        if (delivery === "badge" && systemAllowed()) {
          badge();
          record("badge", "not-target");
        } else record("none", "not-target");
        return true;
      }
      const { ask: current, project: launching, activeThread, onScreenProjects } = now.current;
      if (!projectAlertsAllowedHere(serving, current.launchedIn.projectId as ProjectId)) {
        record("none", "project-scope");
        return true;
      }
      if (activeThread?.environmentId === environmentId && activeThread.threadId === threadId) {
        record("none", "open-thread");
        return false;
      }
      const target = {
        environmentId,
        threadId,
        ...(current.action ? { projectId: current.action.projectId as ProjectId } : {}),
      };
      const say = paneWords(launching !== undefined && isPersonalAssistantProject(launching));
      const machine = actionMachineAt({
        dispatchEnvironmentId: environmentId,
        windowEnvironmentId: ownEnvironmentId,
        identityOf: now.current.identityOf,
        labelOf: () => current.machineLabel ?? undefined,
      });
      const words = wordsOf(current);
      const question = alertQuestion({ reportedBlocker: current.decision });
      const label = (projectOnScreen: boolean) =>
        alertThreadLabel({
          threadName: current.title,
          projectTitle: launching === undefined ? null : projectDisplayTitle(launching),
          projectOnScreen,
        });
      const sound = () => {
        if (!hasNotificationSound(now.current.mode) || sounded.current.has(eventKey)) return;
        sounded.current.add(eventKey);
        void playNotificationSound("input", () =>
          hasNotificationSound(getClientSettings().notificationMode),
        );
      };
      if (inApp) {
        // A window in use sounds; one left in front sounds only when it is the picked device.
        if (delivery === "post" || interactedRecentlyHere()) sound();
        if (!now.current.inApp && !now.current.inputAlerts) {
          record("none", "in-app-off");
          return false;
        }
        const threadLabel = label(
          onScreenProjects?.has(`${serving}:${current.launchedIn.projectId}`) ?? false,
        );
        const toastId = toastManager.add({
          type: "warning",
          title: machine ? (
            <>
              {say(words.title)} on <ActionMachineName machine={machine} />
            </>
          ) : (
            say(words.title)
          ),
          description:
            question === null ? (
              threadLabel
            ) : (
              <>
                <span className="block">{threadLabel}</span>
                <span className="block text-muted-foreground">{question}</span>
              </>
            ),
          // It stays until it is answered, opened or dismissed, as a loaded thread's does (1552).
          timeout: 0,
          data: {
            hideCopyButton: true,
            ...(machine ? { machineColor: machine.color } : {}),
            leadingIcon:
              current.action?.reason === "approval" ? (
                <ShieldQuestionIcon aria-hidden className="size-4 text-warning-foreground" />
              ) : (
                <MessageCircleQuestionIcon aria-hidden className="size-4 text-info-foreground" />
              ),
          },
          actionProps: {
            children: say("Open thread"),
            onClick: () => {
              toastManager.close(toastId);
              void now.current.openChat(target);
            },
          },
        });
        alertToasts.remember(tag, actionKey, toastId, eventKey);
        record("toast", phase === "recheck" ? "owner-idle-now" : "focused");
        return true;
      }
      if (!systemAllowed()) {
        // Sound only: said once, and there is nothing to open.
        if (hasNotificationSound(now.current.mode)) sound();
        record("none", notificationsConnected() ? "system-off" : "notifications-not-connected");
        return hasNotificationSound(now.current.mode);
      }
      const name = label(false) || onMachineText(say(words.title), machine?.name);
      const systemTitle =
        name.length > SYSTEM_TITLE_MAX_LENGTH
          ? `${name.slice(0, SYSTEM_TITLE_MAX_LENGTH - 1).replace(/[\uD800-\uDBFF]$/, "")}…`
          : name;
      const body = onMachineText(question ?? words.body, machine?.name);
      const bridge = window.desktopBridge;
      if (bridge?.showThreadNotification) {
        const shown: ShownNotification = {
          environmentId: serving,
          actionKey,
          close: () => void bridge.closeThreadNotification?.(tag).catch(() => undefined),
        };
        onNotification(tag, shown);
        const posted = await bridge
          .showThreadNotification({ tag, title: systemTitle, body, target })
          .catch(() => false);
        if (posted) sound();
        else onNotification(tag, shown, false);
        record(posted ? "system" : "none", posted ? "posted" : "os-refused");
        // Answered while the system was showing it.
        if (posted && (!mounted.current || eventKeyOf(now.current.ask) !== eventKey)) shown.close();
        return posted;
      }
      if (typeof Notification === "undefined" || Notification.permission !== "granted") {
        record("none", "no-permission");
        return false;
      }
      try {
        const notification = new Notification(systemTitle, { body, tag, silent: true });
        onNotification(tag, {
          environmentId: serving,
          actionKey,
          close: () => notification.close(),
        });
        notification.addEventListener("click", () => {
          notification.close();
          window.focus();
          void now.current.openChat(target);
        });
        sound();
        record("system", "posted");
        return true;
      } catch {
        record("none", "os-failed");
        return false;
      }
    };
    let handled = true;
    void deliverNotificationOnce(eventKey, async () => {
      handled = await deliver("first");
      return handled;
    }).finally(() => {
      // Nothing could show it yet, and no re-check is due: try again.
      if (!handled && !over && !held.current.has(eventKey))
        retry = setTimeout(() => setAttempt((count) => count + 1), RETRY_MS);
    });
    return () => {
      over = true;
      clearTimeout(retry);
    };
  }, [
    alertToasts,
    attempt,
    environmentId,
    eventKey,
    actionKey,
    latest.connected,
    latest.inApp,
    latest.inputAlerts,
    latest.mode,
    level,
    onNotification,
    ready,
    serving,
    tag,
    threadId,
  ]);

  return null;
}
