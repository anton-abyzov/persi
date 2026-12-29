/**
 * The app's own reader of who launched each remote worker and what it asks. It runs beside
 * every sidebar layout, on every route, so ownership of a remote worker never
 * depends on whether the sidebar or Overview is mounted. Each checkout's
 * remote worker poll is one shared atom, so a checkout the sidebar or Overview
 * also reads is polled once.
 *
 * @module appRemoteWorkerLaunchers
 */
import { usePublishRemoteAskAlerts } from "./remoteAskAlerts";
import { usePublishRemoteWorkerLaunchers } from "./remoteWorkerLaunchers";
import { useAttentionMembers, type AttentionProjectMember } from "./useProjectAttention";

/** Publishes the launchers ("app" source) and remote asks of every given checkout while mounted. */
export function useAppRemoteWorkerLaunchers(projects: readonly AttentionProjectMember[]): void {
  const members = useAttentionMembers(projects);
  usePublishRemoteWorkerLaunchers("app", members);
  usePublishRemoteAskAlerts(members);
}
