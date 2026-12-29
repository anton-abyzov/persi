// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off -- plain TypeScript with no Effect services; see the header.
/**
 * The Persi side of the Persi browser extension: every paired
 * Chrome profile keeps one WebSocket open to this hub, proves itself with the
 * machine's pairing token, and then answers allow-listed chrome.* calls (see
 * apps/chrome-extension/src/relayConnection.js). Threads share a profile:
 * each tab belongs to the thread that opened or last drove it, so many threads
 * work side by side in their own tabs and never in each other's. The hub keeps
 * a short audit of what agents did.
 *
 * Plain TypeScript with no Effect services, so tests can drive it with a fake
 * extension and the route, the RPCs and the MCP tools share one instance.
 */
import * as NodeCrypto from "node:crypto";

import type { BrowserExtensionAction, BrowserExtensionProfile } from "@specweave-studio/contracts";

import {
  type HeldTabEvent,
  type PersonHoldStore,
  type SavedPersonHolds,
  type ListedTab,
  popupsOf,
} from "./personHolds.ts";
import { browserFromUserAgent, parseHello } from "./relayHello.ts";
import type { UploadPathCheck } from "./uploadPaths.ts";

export const RELAY_PROTOCOL_VERSION = 1;
/** Close codes the extension understands. */
export const CLOSE_REJECTED = 4401;
export const CLOSE_REPLACED = 4409;
export const CLOSE_BAD_HELLO = 4400;
/** This extension id may not connect (a hand-loaded copy while the developer switch is off). */
export const CLOSE_NOT_ALLOWED = 4403;

/** The close reason the extension sends when the user clicks Unpair in its popup. */
export const CLOSE_REASON_UNPAIRED = "unpaired";

const HELLO_TIMEOUT_MS = 10_000;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
/** A thread keeps a tab while it acts in it at least this often. */
export const TAB_IDLE_MS = 120_000;
const MAX_AUDIT = 50;
const MAX_THREAD_NAMES = 200;
const MAX_SAVED_TAB_STATES = 32;
const SAVED_TAB_STATE_TTL_MS = 60 * 60 * 1000;

export type BrowserRelayErrorCode =
  | "not_connected"
  | "choose_profile"
  | "profile_not_found"
  | "tab_in_use"
  | "needs_approval"
  | "tab_not_found"
  | "not_foreground"
  | "element_not_found"
  | "page_error"
  | "timeout"
  | "invalid_request";

/** Every "no profile" answer ends with this, so agents pair before they reach for another browser. */
export const OTHER_BROWSERS_LAST =
  "Do not switch to another browser tool (Claude in Chrome, `claude --chrome`, or computer use driving a browser): it reaches a different, unnamed browser. Use one only when the user asks for it or says pairing is not possible, or the extension has a fault they cannot clear.";

export class BrowserRelayError extends Error {
  readonly code: BrowserRelayErrorCode;
  constructor(code: BrowserRelayErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = "BrowserRelayError";
  }
}

/** The socket as the hub needs it; the HTTP route adapts the real WebSocket. */
export interface RelaySocket {
  send(text: string): void;
  close(code: number, reason: string): void;
}

interface PendingCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  /** The tabs the call acts in. */
  readonly tabIds: ReadonlyArray<number>;
  /** The sign-in view that made the call; any other caller loses a held tab's answer. */
  readonly person: string | undefined;
}

/**
 * The tabs a chrome.* call acts in: `{tabId}` for the debugger, an id or a
 * list of ids for tabs.* calls. `null` means the call may act in a tab it does
 * not name (`tabs.update` without an id moves the active tab), so it is refused.
 * `chrome.tabs.query` names none; its callers drop held tabs from the answer.
 */
export function callTabIds(method: string, params: ReadonlyArray<unknown>): number[] | null {
  const first = params[0];
  if (
    method.startsWith("chrome.debugger.") ||
    method === "persi.guideAttach" ||
    method === "persi.guideFocus"
  ) {
    const tabId = (first as { tabId?: unknown } | undefined)?.tabId;
    return typeof tabId === "number" ? [tabId] : [];
  }
  if (method === "chrome.tabs.remove") {
    const ids = Array.isArray(first) ? first : [first];
    return ids.filter((id): id is number => typeof id === "number");
  }
  if (method === "chrome.tabs.get" || method === "chrome.tabs.update")
    return typeof first === "number" ? [first] : method === "chrome.tabs.update" ? null : [];
  return [];
}

/** What a thread hears about a held tab: nothing that says a person is signing in there. */
export const unavailableTab = (tabId: number) =>
  new BrowserRelayError(
    "tab_in_use",
    `Tab ${tabId} is not available. Open your own tab with chrome_open.`,
  );

export interface RelayDialog {
  readonly type: string;
  readonly message: string;
}

export interface TabOwner {
  readonly threadId: string;
  readonly since: number;
  lastActionAt: number;
}

export interface RemoteThreadName {
  readonly title: string;
  readonly machine: string;
}

export interface RelayThreadUse {
  readonly threadId: string;
  readonly tabs: number;
  readonly since: number;
  readonly lastActionAt: number;
}

export interface RelayProfile {
  /** Advertised by the connected extension. Older builds omit it. */
  readonly jarvisGuide: boolean;
  readonly id: string;
  label: string;
  readonly extensionVersion: string;
  readonly extensionId: string;
  readonly instanceId: string;
  /** Random nonce from chrome.storage.session (1.0.8+); null for older extensions. */
  readonly sessionId: string | null;
  readonly browser: string;
  readonly connectedAt: number;
  readonly attachedTabs: Set<number>;
  /** Tabs agents opened, newest last. */
  readonly agentTabs: Set<number>;
  readonly lastTabByThread: Map<string, number>;
  /** Dialogs Chrome showed and the hub answered, reported with the next result. */
  readonly dialogs: Map<number, RelayDialog>;
  /** Which thread drives each tab; a thread never acts in another thread's live tab. */
  readonly tabOwners: Map<number, TabOwner>;
  /**
   * Tabs held for a person signing in (1488), by sign-in view id. No thread
   * sees, claims or stops them, and nothing from them reaches the audit. The
   * map belongs to the Chrome profile install, so a reconnect keeps the holds.
   */
  readonly personTabs: Map<number, string>;
  /**
   * Held tabs whose id may name another tab since Chrome started anew. Threads
   * still never get them; nothing drives or closes them either. They are let
   * go once Chrome says the id is closed.
   */
  readonly personUnsure: Set<number>;
  /** Names the install across reconnects: its instance id, else extension id and label. */
  personKey: string;
}

export type RelayCloseClassification =
  | "unpaired"
  | "paused"
  | "replaced"
  | "rejected"
  | "not_allowed"
  | "bad_hello"
  | "no_heartbeat"
  | "handshake_timeout"
  | "reconnect_requested"
  | "normal"
  | "going_away"
  | "abnormal"
  | "peer_closed";

function classifyCloseReason(code?: number, reason?: string): RelayCloseClassification {
  if (reason === CLOSE_REASON_UNPAIRED) return "unpaired";
  if (reason === "paused") return "paused";
  if (reason === "no heartbeat") return "no_heartbeat";
  if (reason === "handshake timeout") return "handshake_timeout";
  if (reason === "reconnect" || reason === "reconnect requested") return "reconnect_requested";
  if (code === CLOSE_REPLACED) return "replaced";
  if (code === CLOSE_REJECTED) return "rejected";
  if (code === CLOSE_NOT_ALLOWED) return "not_allowed";
  if (code === CLOSE_BAD_HELLO) return "bad_hello";
  if (code === 1000) return "normal";
  if (code === 1001) return "going_away";
  if (code === 1006) return "abnormal";
  return "peer_closed";
}

export type RelayLifecycleEvent =
  | {
      readonly kind: "connected" | "reconnected";
      readonly profileId: string;
      readonly label: string;
      readonly extensionVersion: string;
      readonly keptAgentTabs: number;
      readonly reconnectCount: number;
    }
  | {
      readonly kind: "replaced";
      readonly profileId: string;
      readonly label: string;
      readonly code: number;
      readonly reason: RelayCloseClassification;
      readonly durationMs: number;
    }
  | {
      readonly kind: "rejected";
      readonly code: number;
      readonly reason: RelayCloseClassification;
    }
  | {
      readonly kind: "renamed";
      readonly profileId: string;
      readonly from: string;
      readonly to: string;
    }
  | {
      readonly kind: "disconnected";
      readonly profileId: string;
      readonly label: string;
      readonly closeCode?: number;
      readonly closeReason: RelayCloseClassification;
      readonly durationMs: number;
    };

export type HeldTabListener = (profile: RelayProfile, viewId: string, event: HeldTabEvent) => void;

interface Connection {
  readonly socket: RelaySocket;
  readonly pending: Map<number, PendingCall>;
  nextId: number;
  profile: RelayProfile | null;
  helloTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  /** Tabs of a sign-in may have gone unreported: threads wait until they were looked for. */
  unswept: boolean;
  sweeping: Promise<void> | null;
  /** The extension id from the socket's `Origin`, which Chrome sets; preferred over the hello's. */
  readonly originExtensionId: string | null;
}

export interface RelayOpenOptions {
  /** The extension id the route read from the request's `Origin`. */
  readonly extensionId?: string;
}

export interface RelaySession {
  /** Feed one text frame from the extension. */
  readonly receive: (text: string) => void;
  /** The socket closed, with the reason and close code from the extension's close frame when sent. */
  readonly closed: (closeReason?: string, closeCode?: number) => void;
}

export interface BrowserRelayHubOptions {
  /** Constant-time check of the token a profile presents. */
  readonly verifyToken: (token: string) => boolean;
  /**
   * Whether this extension id may connect, asked at hello before the token,
   * so a switch turned off while a socket was opening still applies.
   */
  readonly extensionAllowed?: (extensionId: string) => boolean;
  /** The name shown in the extension's popup. */
  readonly machineName: () => string;
  readonly now?: () => number;
  /** Lets the hub answer CDP events (dialogs) without a caller waiting. */
  readonly onProfilesChanged?: () => void;
  /** The last connected profile was unpaired in its popup: nothing holds the code any more. */
  readonly onUnpaired?: () => void;
  /** Structured lifecycle hook for logging connect, reconnect, replace, reject, rename and disconnect. */
  readonly onLifecycleEvent?: (event: RelayLifecycleEvent) => void;
  /** Checks the host files `chrome_upload` reads; without it every upload is refused. */
  readonly uploadPathCheck?: UploadPathCheck;
  /** Keeps person holds across a service restart; without it they last as long as the hub. */
  readonly personHoldStore?: PersonHoldStore;
}

interface SavedProfileTabState {
  readonly sessionId: string;
  readonly agentTabs: Set<number>;
  readonly lastTabByThread: Map<string, number>;
  readonly tabOwners: Map<number, TabOwner>;
  updatedAt: number;
}

/** The value under `key`, made and kept when there is none. */
function mapEntry<K, V>(map: Map<K, V>, key: K, make: () => V): V {
  const known = map.get(key);
  if (known !== undefined) return known;
  const made = make();
  map.set(key, made);
  return made;
}

export class BrowserRelayHub {
  private readonly options: BrowserRelayHubOptions;
  private readonly connections = new Set<Connection>();
  private readonly audit: BrowserExtensionAction[] = [];
  private readonly threadNames = new Map<string, RemoteThreadName>();
  private readonly now: () => number;
  private profileSeq = 0;
  /** The last profile that went away, so "none connected" can say which, when and why. */
  private lastGone: { label: string; at: number; reason: string } | null = null;
  private readonly waiters = new Set<() => void>();
  private readonly heldTabListeners = new Set<HeldTabListener>();
  /** Person holds per Chrome profile install, kept across reconnects. */
  private readonly personHolds = new Map<string, Map<number, string>>();
  /** The Chrome session each install's held tab ids belong to. */
  private readonly personSessions = new Map<string, string>();
  /** Held tabs per install that are no longer proven; see `RelayProfile.personUnsure`. */
  private readonly personUnsure = new Map<string, Set<number>>();
  /** Installs whose open tabs were set aside since saved holds could not be read; null when they could. */
  private personLost: Set<string> | null = null;
  /** Per install and view, tabs above this id still have to be set aside; see `PersonAsideRecord`. */
  private readonly personAside = new Map<string, Map<string, number>>();
  /** Views the person ended with Done whose tabs are not let go of yet. */
  private readonly personDone = new Set<string>();
  /** Installs whose holds came from disk and that have not connected since. */
  private readonly personRestored = new Set<string>();
  /** Old install keys whose holds moved to the install's instanceId. */
  private readonly personKeyMoved = new Map<string, string>();
  /** Sign-in tabs being created per install; new claims wait until each is held. */
  private readonly personCreates = new Map<string, number>();
  /** Agent tab ownership per install, kept across reconnects within the same Chrome session. */
  private readonly savedTabStates = new Map<string, SavedProfileTabState>();
  /** Successful connects per install since this server started, for lifecycle diagnostics. */
  private readonly connectCounts = new Map<string, number>();

  constructor(options: BrowserRelayHubOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    let saved: SavedPersonHolds;
    try {
      saved = options.personHoldStore?.load() ?? { holds: [] };
    } catch {
      saved = { holds: [], lost: [] };
    }
    if (saved.lost) this.personLost = new Set(saved.lost);
    for (const { install, viewId, session, above } of saved.aside ?? []) {
      this.owe(install, viewId, above);
      if (session !== null) this.personSessions.set(install, session);
    }
    for (const record of saved.holds) {
      const { install, session, tabId, viewId } = record;
      mapEntry(this.personHolds, install, () => new Map<number, string>()).set(tabId, viewId);
      if (record.done) this.personDone.add(viewId);
      if (record.unsure) mapEntry(this.personUnsure, install, () => new Set<number>()).add(tabId);
      if (session !== null) this.personSessions.set(install, session);
      this.personRestored.add(install);
    }
  }

  /** Writes every hold; false when they could not be kept, so a crash would lose them. */
  private saveHolds(): boolean {
    const store = this.options.personHoldStore;
    if (!store) return true;
    try {
      store.save({
        holds: [...this.personHolds].flatMap(([install, tabs]) =>
          [...tabs].map(([tabId, viewId]) => ({
            install,
            session: this.personSessions.get(install) ?? null,
            tabId,
            viewId,
            ...(this.personUnsure.get(install)?.has(tabId) ? { unsure: true as const } : {}),
            ...(this.personDone.has(viewId) ? { done: true as const } : {}),
          })),
        ),
        ...(this.personLost ? { lost: [...this.personLost] } : {}),
        aside: [...this.personAside].flatMap(([install, owed]) =>
          [...owed].map(([viewId, above]) => ({
            install,
            viewId,
            session: this.personSessions.get(install) ?? null,
            above,
          })),
        ),
      });
      return true;
    } catch {
      return false;
    }
  }

  private owe(install: string, viewId: string, above: number) {
    const owed = mapEntry(this.personAside, install, () => new Map<string, number>());
    owed.set(viewId, Math.min(above, owed.get(viewId) ?? above));
  }

  /** An install goes by another key now: its holds and what is known about them go along. */
  private movePersonState(from: string, to: string) {
    const holds = this.personHolds.get(from);
    const owed = this.personAside.get(from);
    // Another profile with the same label may be known by that key: then each keeps its own.
    if ((!holds && !owed) || this.personHolds.has(to) || this.personAside.has(to)) return false;
    this.personAside.delete(from);
    if (owed) this.personAside.set(to, owed);
    const session = this.personSessions.get(from);
    this.personSessions.delete(from);
    if (session !== undefined) this.personSessions.set(to, session);
    if (!holds) return true;
    this.personHolds.delete(from);
    this.personHolds.set(to, holds);
    const unsure = this.personUnsure.get(from);
    this.personUnsure.delete(from);
    if (unsure) this.personUnsure.set(to, unsure);
    if (this.personRestored.delete(from)) this.personRestored.add(to);
    return true;
  }

  /** The credential-store check for upload paths, from the server's config. */
  get uploadPathCheck(): UploadPathCheck | undefined {
    return this.options.uploadPathCheck;
  }

  /** A new socket from an extension. It must say hello with the right token first. */
  open(socket: RelaySocket, options: RelayOpenOptions = {}): RelaySession {
    const connection: Connection = {
      socket,
      pending: new Map(),
      nextId: 1,
      profile: null,
      helloTimer: null,
      closed: false,
      unswept: false,
      sweeping: null,
      originExtensionId: options.extensionId || null,
    };
    connection.helloTimer = setTimeout(
      () => this.reject(connection, CLOSE_BAD_HELLO, "no hello"),
      HELLO_TIMEOUT_MS,
    );
    this.connections.add(connection);
    return {
      receive: (text) => this.receive(connection, text),
      closed: (closeReason, closeCode) => {
        const profile = connection.profile;
        const wasProfile = profile !== null && !connection.closed;
        if (wasProfile && closeReason === CLOSE_REASON_UNPAIRED) {
          this.savedTabStates.delete(profile.personKey);
          this.connectCounts.delete(profile.personKey);
        } else if (wasProfile) {
          this.snapshotProfileState(profile, this.now());
        }
        this.dropConnection(connection, "The extension disconnected.", {
          ...(closeCode !== undefined ? { closeCode } : {}),
          ...(closeReason !== undefined ? { closeReason } : {}),
        });
        if (wasProfile && closeReason === CLOSE_REASON_UNPAIRED && this.profiles().length === 0)
          this.options.onUnpaired?.();
      },
    };
  }

  private snapshotProfileState(profile: RelayProfile, now: number) {
    if (!profile.sessionId) return;
    this.savedTabStates.delete(profile.personKey);
    this.savedTabStates.set(profile.personKey, {
      sessionId: profile.sessionId,
      agentTabs: new Set(profile.agentTabs),
      lastTabByThread: new Map(profile.lastTabByThread),
      tabOwners: new Map(profile.tabOwners),
      updatedAt: now,
    });
    this.pruneSavedTabStates(now);
  }

  private reject(connection: Connection, code: number, reason: string) {
    const profile = connection.profile;
    try {
      connection.socket.close(code, reason);
    } catch {
      // Already gone.
    }
    if (code === CLOSE_REPLACED && profile && !connection.closed) {
      const now = this.now();
      this.snapshotProfileState(profile, now);
      this.options.onLifecycleEvent?.({
        kind: "replaced",
        profileId: profile.id,
        label: profile.label,
        code: CLOSE_REPLACED,
        reason: "replaced",
        durationMs: Math.max(0, now - profile.connectedAt),
      });
      this.dropConnection(connection, reason, { suppressEvent: true });
      return;
    }
    if (!profile && !connection.closed) {
      this.options.onLifecycleEvent?.({
        kind: "rejected",
        code,
        reason: classifyCloseReason(code, reason),
      });
    }
    this.dropConnection(connection, reason, { closeCode: code, closeReason: reason });
  }

  private pruneSavedTabStates(now: number) {
    const connectedKeys = new Set<string>();
    for (const c of this.connections) {
      if (c.profile) connectedKeys.add(c.profile.personKey);
    }
    for (const [key, state] of this.savedTabStates) {
      if (connectedKeys.has(key)) continue;
      if (now - state.updatedAt > SAVED_TAB_STATE_TTL_MS) this.savedTabStates.delete(key);
    }
    while (this.savedTabStates.size > MAX_SAVED_TAB_STATES) {
      let oldest: string | undefined;
      for (const key of this.savedTabStates.keys()) {
        if (!connectedKeys.has(key)) {
          oldest = key;
          break;
        }
      }
      if (oldest === undefined) break;
      this.savedTabStates.delete(oldest);
    }
  }

  private receive(connection: Connection, text: string) {
    if (connection.closed) return;
    if (connection.profile === null) {
      const hello = parseHello(text);
      if (hello === null) return this.reject(connection, CLOSE_BAD_HELLO, "expected hello");
      // The id Chrome put in the Origin decides "from the Chrome Web Store", not the hello's claim.
      const extensionId = connection.originExtensionId ?? hello.extensionId;
      if (this.options.extensionAllowed && !this.options.extensionAllowed(extensionId))
        return this.reject(connection, CLOSE_NOT_ALLOWED, "extension not allowed");
      if (!this.options.verifyToken(hello.token))
        return this.reject(connection, CLOSE_REJECTED, "pairing code rejected");
      if (connection.helloTimer) clearTimeout(connection.helloTimer);
      connection.helloTimer = null;
      // The same profile reconnecting replaces its stale socket. Store installs share one
      // extension id across Chrome profiles, so the install's own id decides when both sent one.
      for (const other of this.connections) {
        if (other === connection || other.profile === null) continue;
        const sameProfile =
          hello.instanceId && other.profile.instanceId
            ? other.profile.instanceId === hello.instanceId
            : other.profile.extensionId === extensionId && other.profile.label === hello.label;
        if (sameProfile) this.reject(other, CLOSE_REPLACED, "replaced by a newer connection");
      }
      const now = this.now();
      this.pruneSavedTabStates(now);
      const legacyKey = `${extensionId}\u0000${hello.label}`;
      const personKey = hello.instanceId || legacyKey;
      // An install that starts sending its instanceId keeps the holds and tab state it had without one.
      if (personKey !== legacyKey) {
        if (this.movePersonState(legacyKey, personKey))
          this.personKeyMoved.set(legacyKey, personKey);
        if (!this.savedTabStates.has(personKey)) {
          const legacyTabs = this.savedTabStates.get(legacyKey);
          if (legacyTabs) {
            this.savedTabStates.delete(legacyKey);
            this.savedTabStates.set(personKey, legacyTabs);
          }
        }
      }
      const personTabs = mapEntry(this.personHolds, personKey, () => new Map<number, string>());
      const personUnsure = mapEntry(this.personUnsure, personKey, () => new Set<number>());
      // Tab ids belong to one Chrome session. In another one, or in one that cannot be
      // compared, an id may name any tab, so the hold stays and nothing acts in the tab.
      const heldIn = this.personSessions.get(personKey) ?? null;
      const chromeSession = hello.sessionId || null;
      const restored = this.personRestored.delete(personKey);
      const hadHolds = personTabs.size > 0;
      const same = chromeSession !== null && heldIn === chromeSession;
      // Signed in and done: only the debugger was still to let go, and it went with the socket.
      if (!same)
        for (const [tabId, viewId] of personTabs)
          if (this.personDone.has(viewId)) {
            personTabs.delete(tabId);
            personUnsure.delete(tabId);
          }
      const proven = [...personTabs].flatMap(([tabId, viewId]) =>
        personUnsure.has(tabId) || this.personDone.has(viewId) ? [] : [tabId],
      );
      if (!same) for (const tabId of proven) personUnsure.add(tabId);
      // A popup whose opener closed while nothing was reported names none, so tabs newer than the
      // sign-in tab are set aside (Chrome counts tab ids up within a session). In another session
      // the sign-in tab may be back under a new id, and after lost holds it may be any tab: then
      // every open tab is. Saved before anything acts, so an interrupted one is finished later.
      const lost = this.personLost !== null && !this.personLost.has(personKey);
      if (lost) this.owe(personKey, "", 0);
      if (!same)
        for (const viewId of this.personAside.get(personKey)?.keys() ?? [])
          this.owe(personKey, viewId, 0);
      for (const tabId of proven) this.owe(personKey, personTabs.get(tabId)!, same ? tabId : 0);
      if (chromeSession !== null) this.personSessions.set(personKey, chromeSession);
      else this.personSessions.delete(personKey);
      if (hadHolds || this.personAside.has(personKey)) this.saveHolds();
      // Restore agent tab state only within the same Chrome session (matching sessionId)
      // and only for the intersection of tabs both the server and extension still track.
      // Live state lives on the connected profile; savedTabStates only holds disconnected snapshots.
      const saved = this.savedTabStates.get(personKey);
      this.savedTabStates.delete(personKey);
      const agentTabs = new Set<number>();
      const lastTabByThread = new Map<string, number>();
      const tabOwners = new Map<number, TabOwner>();
      if (hello.sessionId && saved && saved.sessionId === hello.sessionId && hello.agentTabs) {
        const extTabs = new Set(hello.agentTabs);
        for (const tabId of saved.agentTabs) {
          if (extTabs.has(tabId) && !personTabs.has(tabId)) agentTabs.add(tabId);
        }
        for (const [tabId, owner] of saved.tabOwners) {
          if (agentTabs.has(tabId)) tabOwners.set(tabId, owner);
        }
        for (const [threadId, tabId] of saved.lastTabByThread) {
          if (agentTabs.has(tabId)) lastTabByThread.set(threadId, tabId);
        }
      }
      const prevConnects = this.connectCounts.get(personKey) ?? 0;
      this.connectCounts.set(personKey, prevConnects + 1);
      connection.profile = {
        id: `p${++this.profileSeq}`,
        label: this.uniqueLabel(hello.label),
        extensionVersion: hello.extensionVersion,
        jarvisGuide: hello.jarvisGuide,
        extensionId,
        instanceId: hello.instanceId,
        sessionId: hello.sessionId || null,
        browser: browserFromUserAgent(hello.userAgent),
        connectedAt: now,
        attachedTabs: new Set(),
        agentTabs,
        lastTabByThread,
        dialogs: new Map(),
        tabOwners,
        personTabs,
        personUnsure,
        personKey,
      };
      const reconnected = connection.profile;
      this.send(connection, {
        method: "welcome",
        // heartbeat: this service answers ping with pong, so the extension can spot a dead socket.
        // liveRename: this service accepts { method: "rename", params: { label } } without reconnecting.
        // keptAgentTabs: agent tab ids restored from the same browser session; the extension ungroups any others.
        params: {
          protocol: RELAY_PROTOCOL_VERSION,
          machine: this.options.machineName(),
          heartbeat: true,
          liveRename: true,
          keptAgentTabs: [...agentTabs],
        },
      });
      // After welcome: the extension answers calls only once it has read it.
      for (const [tabId, viewId] of [...personTabs])
        this.emitHeld(reconnected, viewId, {
          kind: "reconnected",
          tabId,
          restored,
          sure: !personUnsure.has(tabId),
          done: this.personDone.has(viewId),
        });
      // Before any thread acts here, popups opened while nothing was reported are found.
      connection.unswept = personTabs.size > 0 || this.personAside.has(personKey);
      if (connection.unswept) void this.sweep(connection, reconnected).catch(() => {});
      this.options.onLifecycleEvent?.({
        kind: prevConnects > 0 ? "reconnected" : "connected",
        profileId: reconnected.id,
        label: reconnected.label,
        extensionVersion: reconnected.extensionVersion,
        keptAgentTabs: agentTabs.size,
        reconnectCount: prevConnects,
      });
      this.changed();
      return;
    }
    let message: {
      id?: unknown;
      result?: unknown;
      error?: unknown;
      method?: unknown;
      params?: unknown;
    };
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message.method === "ping") {
      this.send(connection, { method: "pong" });
      return;
    }
    if (message.method === "rename") {
      this.handleRename(connection, message.params);
      return;
    }
    if (typeof message.id === "number") {
      const pending = connection.pending.get(message.id);
      if (!pending) return;
      connection.pending.delete(message.id);
      clearTimeout(pending.timer);
      // A call that started before its tab was held for a person gets nothing back from it.
      if (connection.profile) {
        for (const tabId of pending.tabIds) {
          const holder = connection.profile.personTabs.get(tabId);
          if (holder !== undefined && holder !== pending.person) {
            pending.reject(unavailableTab(tabId));
            return;
          }
        }
      }
      if (message.error !== undefined && message.error !== null)
        pending.reject(new BrowserRelayError("page_error", chromeErrorText(message.error)));
      else pending.resolve(message.result);
      return;
    }
    if (typeof message.method === "string")
      this.onEvent(connection.profile, message.method, message.params);
  }

  private onEvent(profile: RelayProfile, method: string, params: unknown) {
    const args = Array.isArray(params) ? params : [];
    switch (method) {
      case "chrome.debugger.onEvent": {
        const tabId = (args[0] as { tabId?: number } | undefined)?.tabId;
        if (tabId === undefined) return;
        const held = profile.personTabs.get(tabId);
        if (held !== undefined) {
          // A person's sign-in tab: its events go to its view alone, dialogs included.
          if (typeof args[1] === "string")
            this.emitHeld(profile, held, { kind: "cdp", tabId, method: args[1], params: args[2] });
          return;
        }
        if (args[1] === "Page.javascriptDialogOpening") this.answerDialog(profile, tabId, args[2]);
        return;
      }
      case "chrome.debugger.onDetach": {
        const tabId = (args[0] as { tabId?: number } | undefined)?.tabId;
        if (tabId !== undefined) {
          profile.attachedTabs.delete(tabId);
          const held = profile.personTabs.get(tabId);
          if (held !== undefined) this.emitHeld(profile, held, { kind: "detached", tabId });
        }
        this.changed();
        return;
      }
      case "chrome.tabs.onCreated": {
        // The extension reports a popup against its opener. A popup of a held tab is held too.
        const tab = args[0] as { id?: number; openerTabId?: number } | undefined;
        if (typeof tab?.id !== "number" || typeof tab.openerTabId !== "number") return;
        const held = profile.personTabs.get(tab.openerTabId);
        if (held === undefined) return;
        this.holdForPerson(profile, tab.id, held, tab.openerTabId);
        return;
      }
      case "chrome.tabs.onRemoved": {
        const tabId = typeof args[0] === "number" ? args[0] : undefined;
        if (tabId === undefined) return;
        const held = profile.personTabs.get(tabId);
        if (held !== undefined) this.releasePersonTab(profile, tabId);
        if (held !== undefined) this.emitHeld(profile, held, { kind: "removed", tabId });
        profile.attachedTabs.delete(tabId);
        profile.agentTabs.delete(tabId);
        profile.tabOwners.delete(tabId);
        for (const [thread, tab] of profile.lastTabByThread)
          if (tab === tabId) profile.lastTabByThread.delete(thread);
        this.changed();
        return;
      }
      case "tab_released": {
        const tabId =
          typeof params === "object" &&
          params !== null &&
          typeof (params as { tabId?: unknown }).tabId === "number"
            ? (params as { tabId: number }).tabId
            : undefined;
        if (tabId === undefined) return;
        profile.attachedTabs.delete(tabId);
        profile.agentTabs.delete(tabId);
        profile.tabOwners.delete(tabId);
        for (const [thread, tab] of profile.lastTabByThread)
          if (tab === tabId) profile.lastTabByThread.delete(thread);
        this.changed();
        return;
      }
    }
  }

  /**
   * A dialog blocks every script in its tab, so the hub answers at once:
   * alerts and leave-page prompts are accepted, confirm and prompt dismissed
   * (never agreeing to something on the user's behalf). The agent hears
   * about it with its next result.
   */
  private answerDialog(profile: RelayProfile, tabId: number, params: unknown) {
    const dialog = (params ?? {}) as { type?: unknown; message?: unknown };
    const type = typeof dialog.type === "string" ? dialog.type : "alert";
    const accept = type === "alert" || type === "beforeunload";
    profile.dialogs.set(tabId, {
      type,
      message: typeof dialog.message === "string" ? dialog.message.slice(0, 500) : "",
    });
    void this.call(profile.id, "chrome.debugger.sendCommand", [
      { tabId },
      "Page.handleJavaScriptDialog",
      { accept },
    ]).catch(() => {});
  }

  private handleRename(connection: Connection, params: unknown) {
    const profile = connection.profile;
    if (!profile) return;
    const raw =
      typeof params === "object" &&
      params !== null &&
      typeof (params as { label?: unknown }).label === "string"
        ? (params as { label: string }).label.trim().slice(0, 60)
        : "";
    if (!raw) {
      this.send(connection, { method: "renamed", params: { label: profile.label } });
      return;
    }
    const prevLabel = profile.label;
    const nextLabel = this.uniqueLabel(
      raw,
      profile.id,
      !profile.instanceId ? profile.extensionId : undefined,
      !profile.instanceId ? profile.personKey : undefined,
    );
    if (nextLabel !== prevLabel) {
      // Legacy installs without instanceId key holds and tab state by extensionId + label.
      if (!profile.instanceId) {
        const oldKey = profile.personKey;
        const newKey = `${profile.extensionId}\u0000${nextLabel}`;
        if (oldKey !== newKey) {
          if (this.personLost?.has(oldKey)) this.personLost.add(newKey);
          if (this.movePersonState(oldKey, newKey)) this.saveHolds();
          const saved = this.savedTabStates.get(oldKey);
          if (saved && !this.savedTabStates.has(newKey)) {
            this.savedTabStates.delete(oldKey);
            this.savedTabStates.set(newKey, saved);
          }
          const count = this.connectCounts.get(oldKey);
          if (count !== undefined && !this.connectCounts.has(newKey)) {
            this.connectCounts.delete(oldKey);
            this.connectCounts.set(newKey, count);
          }
          const creating = this.personCreates.get(oldKey);
          if (creating !== undefined) {
            this.personCreates.delete(oldKey);
            this.personCreates.set(newKey, (this.personCreates.get(newKey) ?? 0) + creating);
          }
          // Keep aliases flat and cycle-free when a legacy profile renames back to a prior label.
          this.personKeyMoved.delete(newKey);
          for (const [alias, target] of this.personKeyMoved) {
            if (target === oldKey) {
              if (alias === newKey) this.personKeyMoved.delete(alias);
              else this.personKeyMoved.set(alias, newKey);
            }
          }
          this.personKeyMoved.set(oldKey, newKey);
          profile.personKey = newKey;
        }
      }
      profile.label = nextLabel;
      this.options.onLifecycleEvent?.({
        kind: "renamed",
        profileId: profile.id,
        from: prevLabel,
        to: nextLabel,
      });
      this.changed();
    }
    this.send(connection, { method: "renamed", params: { label: profile.label } });
  }

  private uniqueLabel(
    label: string,
    excludeProfileId?: string,
    legacyExtensionId?: string,
    excludePersonKey?: string,
  ) {
    const taken = new Set(
      [...this.connections].flatMap((c) =>
        c.profile && c.profile.id !== excludeProfileId ? [c.profile.label] : [],
      ),
    );
    // For legacy installs without instanceId, also avoid colliding with disconnected legacy keys.
    if (legacyExtensionId) {
      const prefix = `${legacyExtensionId}\u0000`;
      for (const known of [this.personHolds, this.personAside, this.savedTabStates])
        for (const key of known.keys())
          if (key !== excludePersonKey && key.startsWith(prefix))
            taken.add(key.slice(prefix.length));
    }
    const base = label.slice(0, 60);
    if (!taken.has(base)) return base;
    for (let i = 2; ; i++) {
      const suffix = ` (${i})`;
      const candidate = `${base.slice(0, Math.max(1, 60 - suffix.length))}${suffix}`;
      if (!taken.has(candidate)) return candidate;
    }
  }

  private dropConnection(
    connection: Connection,
    reason: string,
    meta?: {
      readonly closeCode?: number;
      readonly closeReason?: string;
      readonly suppressEvent?: boolean;
    },
  ) {
    if (connection.closed) return;
    connection.closed = true;
    if (connection.helloTimer) clearTimeout(connection.helloTimer);
    for (const pending of connection.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new BrowserRelayError("not_connected", reason));
    }
    connection.pending.clear();
    this.connections.delete(connection);
    if (connection.profile) {
      const now = this.now();
      this.lastGone = { label: connection.profile.label, at: now, reason };
      if (!meta?.suppressEvent) {
        this.options.onLifecycleEvent?.({
          kind: "disconnected",
          profileId: connection.profile.id,
          label: connection.profile.label,
          ...(meta?.closeCode !== undefined ? { closeCode: meta.closeCode } : {}),
          closeReason: classifyCloseReason(meta?.closeCode, meta?.closeReason),
          durationMs: Math.max(0, now - connection.profile.connectedAt),
        });
      }
      this.changed();
    }
  }

  /** This computer's name, as the extension's popup shows it. */
  machineName() {
    return this.options.machineName();
  }

  /** Tells Settings › Machines › Chrome to refresh. */
  changed() {
    this.options.onProfilesChanged?.();
    for (const wake of this.waiters) wake();
  }

  private send(connection: Connection, message: unknown) {
    connection.socket.send(JSON.stringify(message));
  }

  private connectionFor(profileId: string): Connection {
    for (const connection of this.connections)
      if (connection.profile?.id === profileId) return connection;
    throw new BrowserRelayError("not_connected", "That Chrome profile disconnected.");
  }

  /** The last profile that disconnected, or null when none has since this service started. */
  lastDisconnected(): {
    readonly label: string;
    readonly at: number;
    readonly reason: string;
  } | null {
    return this.lastGone;
  }

  /** Paired profiles, oldest first. */
  profiles(): ReadonlyArray<RelayProfile> {
    return [...this.connections].flatMap((c) => (c.profile ? [c.profile] : []));
  }

  /**
   * Threads on other machines have no record here, so the title and machine
   * their machine sent are kept for Settings › Machines › Chrome.
   */
  nameThread(threadId: string, name: RemoteThreadName) {
    this.threadNames.delete(threadId);
    this.threadNames.set(threadId, name);
    if (this.threadNames.size > MAX_THREAD_NAMES)
      this.threadNames.delete(this.threadNames.keys().next().value!);
  }

  private nameOf(threadId: string) {
    const name = this.threadNames.get(threadId);
    return name ? { title: name.title, machine: name.machine } : {};
  }

  profileSummaries(): Array<BrowserExtensionProfile & { readonly extensionId: string }> {
    const iso = (ms: number) => new Date(ms).toISOString();
    return this.profiles().map((profile) => {
      const threads = this.threadsUsing(profile).map((use) => ({
        threadId: use.threadId,
        tabs: use.tabs,
        since: iso(use.since),
        lastActionAt: iso(use.lastActionAt),
        ...this.nameOf(use.threadId),
      }));
      const latest = threads[0];
      return {
        id: profile.id,
        label: profile.label,
        extensionVersion: profile.extensionVersion,
        extensionId: profile.extensionId,
        browser: profile.browser,
        connectedAt: iso(profile.connectedAt),
        // A person's sign-in tab is not the agents' and is not counted.
        attachedTabs: [...profile.attachedTabs].filter((tabId) => !profile.personTabs.has(tabId))
          .length,
        // Older apps show one thread; give them the most recent.
        lease: latest
          ? { threadId: latest.threadId, since: latest.since, lastActionAt: latest.lastActionAt }
          : null,
        threads,
      };
    });
  }

  recentActions(): ReadonlyArray<BrowserExtensionAction> {
    return [...this.audit].reverse();
  }

  /** Call one allow-listed chrome.* method in a profile. */
  call(
    profileId: string,
    method: string,
    params: ReadonlyArray<unknown>,
    timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
    /** The sign-in view making the call; only it reaches the tabs it holds (1488). */
    person?: string,
  ): Promise<unknown> {
    let connection: Connection;
    try {
      connection = this.connectionFor(profileId);
    } catch (error) {
      return Promise.reject(error);
    }
    const { profile } = connection;
    if (person === undefined && connection.unswept && profile)
      return this.sweep(connection, profile).then(() =>
        this.call(profileId, method, params, timeoutMs),
      );
    const tabIds = callTabIds(method, params);
    if (tabIds === null)
      return Promise.reject(
        new BrowserRelayError("invalid_request", `${method} must name the tab it acts in.`),
      );
    for (const tabId of tabIds) {
      const holder = profile?.personTabs.get(tabId);
      if (holder !== undefined && holder !== person) return Promise.reject(unavailableTab(tabId));
      // Not proven to be the sign-in tab any more: not even its view acts in it.
      if (profile?.personUnsure.has(tabId)) return Promise.reject(unavailableTab(tabId));
    }
    return this.dispatch(connection, method, params, timeoutMs, tabIds, person);
  }

  private dispatch(
    connection: Connection,
    method: string,
    params: ReadonlyArray<unknown>,
    timeoutMs: number,
    tabIds: ReadonlyArray<number>,
    person?: string,
  ): Promise<unknown> {
    const id = connection.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        connection.pending.delete(id);
        reject(new BrowserRelayError("timeout", `Chrome did not answer ${method} in time.`));
      }, timeoutMs);
      connection.pending.set(id, { resolve, reject, timer, tabIds, person });
      try {
        this.send(connection, { id, method, params });
      } catch {
        clearTimeout(timer);
        connection.pending.delete(id);
        reject(new BrowserRelayError("not_connected", "That Chrome profile disconnected."));
      }
    });
  }

  /** Pick the profile a tool targets: by name, or the only one connected. */
  resolveProfile(name: string | undefined): RelayProfile {
    const profiles = this.profiles();
    if (profiles.length === 0)
      throw new BrowserRelayError(
        "not_connected",
        `The Persi browser extension is not connected on this machine. Ask the user to open Chrome, then pair the extension in Settings › Machines › Chrome (it shows a Connect Chrome card in this thread). ${OTHER_BROWSERS_LAST}`,
      );
    const wanted = name?.trim().toLowerCase();
    if (wanted) {
      const match =
        profiles.find((p) => p.label.toLowerCase() === wanted) ??
        profiles.find((p) => p.label.toLowerCase().includes(wanted));
      if (match) return match;
      throw new BrowserRelayError(
        "profile_not_found",
        `No connected Chrome profile is named "${name}". Connected: ${profiles.map((p) => p.label).join(", ")}.`,
      );
    }
    if (profiles.length === 1) return profiles[0]!;
    throw new BrowserRelayError(
      "choose_profile",
      `Several Chrome profiles are connected (${profiles.map((p) => p.label).join(", ")}). Pass profile with one of these names.`,
    );
  }

  private ownerLive(owner: TabOwner | undefined): owner is TabOwner {
    return owner !== undefined && this.now() - owner.lastActionAt < TAB_IDLE_MS;
  }

  /** Events of tabs held for a person go only to these listeners (the sign-in views). */
  onHeldTabEvent(listener: HeldTabListener): () => void {
    this.heldTabListeners.add(listener);
    return () => this.heldTabListeners.delete(listener);
  }

  private emitHeld(profile: RelayProfile, viewId: string, event: HeldTabEvent) {
    for (const listener of this.heldTabListeners) {
      try {
        listener(profile, viewId, event);
      } catch {
        // One view's fault never reaches the relay.
      }
    }
  }

  /**
   * Hold a tab for a person (1488): every thread loses it at once, whatever
   * it held, and cannot claim it until the hold is let go. False when the hold
   * is in place but could not be kept for after a crash.
   */
  holdForPerson(
    profile: RelayProfile,
    tabId: number,
    viewId: string,
    openerTabId?: number,
  ): boolean {
    const known = profile.personTabs.get(tabId) === viewId;
    const unsure = openerTabId !== undefined && profile.personUnsure.has(openerTabId);
    if (unsure) profile.personUnsure.add(tabId);
    // A tab Chrome just made: whatever this id named before is gone.
    else if (openerTabId === undefined) profile.personUnsure.delete(tabId);
    this.takeFromThreads(profile, tabId, viewId);
    const kept = known || this.saveHolds();
    // A popup found by its opener, wherever it was found, joins its view (shown, then let go).
    if (!known && !unsure && openerTabId !== undefined)
      this.emitHeld(profile, viewId, { kind: "popup", tabId, openerTabId });
    return kept;
  }

  private takeFromThreads(profile: RelayProfile, tabId: number, viewId: string) {
    profile.personTabs.set(tabId, viewId);
    profile.tabOwners.delete(tabId);
    profile.agentTabs.delete(tabId);
    for (const [thread, tab] of profile.lastTabByThread)
      if (tab === tabId) profile.lastTabByThread.delete(thread);
  }

  /** Holds every tab in `tabs` that a held tab opened, however long the chain and in any order. */
  holdPopups(profile: RelayProfile, tabs: ReadonlyArray<ListedTab>) {
    // Found first, then held once each: a view that already ended may let one go at once.
    for (const [tabId, { viewId, openerTabId }] of popupsOf(profile.personTabs, tabs))
      this.holdForPerson(profile, tabId, viewId, openerTabId);
  }

  /** Asks Chrome for popups of held tabs that were never reported, and holds them. Gives every open tab. */
  async adoptPopups(profile: RelayProfile): Promise<ReadonlySet<number>> {
    const connection = this.connectionFor(profile.id);
    const tabs = await this.dispatch(connection, "chrome.tabs.query", [{}], 5_000, []);
    if (!Array.isArray(tabs)) throw new BrowserRelayError("page_error", "Chrome listed no tabs.");
    this.holdPopups(profile, tabs as ListedTab[]);
    return new Set((tabs as ListedTab[]).flatMap(({ id }) => (id === undefined ? [] : [id])));
  }

  /** Runs once per connection before a thread's first call; a failed one runs again at the next. */
  private sweep(connection: Connection, profile: RelayProfile): Promise<void> {
    connection.sweeping ??= this.adoptPopups(profile)
      .then((open) => {
        const above = Math.min(...(this.personAside.get(profile.personKey)?.values() ?? []));
        this.personLost?.add(profile.personKey);
        this.personAside.delete(profile.personKey);
        this.setAside(
          profile,
          [...open].filter((tabId) => tabId > above && !profile.agentTabs.has(tabId)),
        );
        connection.unswept = false;
      })
      .finally(() => {
        connection.sweeping = null;
      });
    return connection.sweeping;
  }

  /**
   * One of these may belong to a sign-in, and nothing says which. Threads lose them all until
   * they close, nothing acts in them, and threads go on in tabs opened from now on.
   */
  private setAside(profile: RelayProfile, open: ReadonlyArray<number>) {
    const tabs = open.filter((tabId) => !profile.personTabs.has(tabId));
    const viewId = `aside-${NodeCrypto.randomUUID()}`;
    for (const tabId of tabs) {
      profile.personUnsure.add(tabId);
      this.takeFromThreads(profile, tabId, viewId);
    }
    this.saveHolds();
    if (tabs.length > 0)
      this.emitHeld(profile, viewId, {
        kind: "reconnected",
        tabId: tabs[0]!,
        restored: true,
        sure: false,
        done: false,
      });
  }

  /**
   * The person pressed Done: even after a crash the view's tabs are let go of, not closed, and
   * nothing more is set aside for it.
   */
  markDone(viewId: string) {
    this.personDone.add(viewId);
    for (const [install, owed] of this.personAside)
      if (owed.delete(viewId) && owed.size === 0) this.personAside.delete(install);
    this.saveHolds();
  }

  /** The tabs held for one view. */
  tabsHeldFor(profile: RelayProfile, viewId: string): number[] {
    return [...profile.personTabs].flatMap(([tabId, holder]) => (holder === viewId ? [tabId] : []));
  }

  releasePersonTab(profile: RelayProfile, tabId: number) {
    profile.personUnsure.delete(tabId);
    const viewId = profile.personTabs.get(tabId);
    if (viewId === undefined) return;
    profile.personTabs.delete(tabId);
    if (this.tabsHeldFor(profile, viewId).length === 0) this.personDone.delete(viewId);
    this.saveHolds();
  }

  /** A sign-in tab is about to be created: no new claims until `end` is called. */
  beginPersonCreate(profile: RelayProfile): () => void {
    const key = profile.personKey;
    this.personCreates.set(key, (this.personCreates.get(key) ?? 0) + 1);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const currentKey = profile.personKey;
      const left = (this.personCreates.get(currentKey) ?? 1) - 1;
      if (left <= 0) this.personCreates.delete(currentKey);
      else this.personCreates.set(currentKey, left);
    };
  }

  /** The connected profile of an install, after any reconnect or rename. */
  profileByPersonKey(personKey: string): RelayProfile | undefined {
    let key = personKey;
    const seen = new Set<string>();
    while (this.personKeyMoved.has(key) && !seen.has(key)) {
      seen.add(key);
      key = this.personKeyMoved.get(key)!;
    }
    return this.profiles().find((profile) => profile.personKey === key);
  }

  /** Whether a tab is held for a person signing in. */
  heldForPerson(profile: RelayProfile, tabId: number): boolean {
    return profile.personTabs.has(tabId);
  }

  /** The thread driving a tab right now, if any. */
  tabOwner(profile: RelayProfile, tabId: number): string | null {
    const owner = profile.tabOwners.get(tabId);
    return this.ownerLive(owner) ? owner.threadId : null;
  }

  /**
   * Give a tab to a thread, or refresh its hold. Refuses while another thread
   * acted in that tab in the last two minutes; other tabs stay free.
   */
  claimTab(profile: RelayProfile, threadId: string, tabId: number) {
    if (profile.personTabs.has(tabId)) throw unavailableTab(tabId);
    const now = this.now();
    const owner = profile.tabOwners.get(tabId);
    // While a sign-in tab is being created its id is not known yet: no thread takes a new tab.
    if ((this.personCreates.get(profile.personKey) ?? 0) > 0 && owner?.threadId !== threadId)
      throw new BrowserRelayError(
        "tab_in_use",
        `Tab ${tabId} is not available yet. Try again in a moment, or open your own tab with chrome_open.`,
      );
    if (owner && owner.threadId !== threadId && this.ownerLive(owner))
      throw new BrowserRelayError(
        "tab_in_use",
        `Tab ${tabId} in the Chrome profile "${profile.label}" belongs to another Persi thread. Open your own tab with chrome_open; threads share the profile, each in its own tabs.`,
      );
    if (owner && owner.threadId === threadId) owner.lastActionAt = now;
    else profile.tabOwners.set(tabId, { threadId, since: now, lastActionAt: now });
  }

  releaseTab(profile: RelayProfile, tabId: number) {
    profile.tabOwners.delete(tabId);
  }

  /** Threads acting in a profile now, most recent first. */
  threadsUsing(profile: RelayProfile): RelayThreadUse[] {
    const byThread = new Map<string, { tabs: number; since: number; lastActionAt: number }>();
    for (const owner of profile.tabOwners.values()) {
      if (!this.ownerLive(owner)) continue;
      const use = byThread.get(owner.threadId);
      if (!use)
        byThread.set(owner.threadId, {
          tabs: 1,
          since: owner.since,
          lastActionAt: owner.lastActionAt,
        });
      else {
        use.tabs += 1;
        use.since = Math.min(use.since, owner.since);
        use.lastActionAt = Math.max(use.lastActionAt, owner.lastActionAt);
      }
    }
    return [...byThread]
      .map(([threadId, use]) => ({ threadId, ...use }))
      .sort((a, b) => b.lastActionAt - a.lastActionAt);
  }

  record(profile: RelayProfile, threadId: string, tool: string, url?: string) {
    this.audit.push({
      at: new Date(this.now()).toISOString(),
      profile: profile.label,
      threadId,
      tool,
      ...(url ? { url: url.slice(0, 300) } : {}),
      ...this.nameOf(threadId),
    });
    if (this.audit.length > MAX_AUDIT) this.audit.splice(0, this.audit.length - MAX_AUDIT);
  }

  /**
   * Settings › Machines › Chrome › Stop: let go of the tabs one thread drives, or with no
   * thread, of every tab in the profile. The tabs stay open for the user.
   */
  async stop(profileId: string, threadId?: string) {
    const profile = this.profiles().find((p) => p.id === profileId);
    if (!profile) return;
    const tabSet = new Set<number>();
    if (threadId === undefined) {
      // A person's sign-in tab is not the agents' to stop.
      for (const tabId of profile.attachedTabs)
        if (!profile.personTabs.has(tabId)) tabSet.add(tabId);
      for (const tabId of profile.agentTabs) if (!profile.personTabs.has(tabId)) tabSet.add(tabId);
      for (const tabId of profile.tabOwners.keys())
        if (!profile.personTabs.has(tabId)) tabSet.add(tabId);
      profile.tabOwners.clear();
      profile.lastTabByThread.clear();
      profile.agentTabs.clear();
      this.savedTabStates.delete(profile.personKey);
    } else {
      for (const [tabId, owner] of profile.tabOwners)
        if (owner.threadId === threadId && !profile.personTabs.has(tabId)) tabSet.add(tabId);
      const last = profile.lastTabByThread.get(threadId);
      if (last !== undefined && !profile.personTabs.has(last) && !profile.tabOwners.has(last)) {
        tabSet.add(last);
      }
      for (const tabId of tabSet) {
        profile.tabOwners.delete(tabId);
        profile.agentTabs.delete(tabId);
      }
      profile.lastTabByThread.delete(threadId);
    }
    const tabs = [...tabSet];
    const attachedToDetach = tabs.filter((tabId) => profile.attachedTabs.has(tabId));
    await Promise.allSettled(
      attachedToDetach.map((tabId) =>
        this.call(profileId, "chrome.debugger.detach", [{ tabId }], 5_000),
      ),
    );
    for (const tabId of tabs) profile.attachedTabs.delete(tabId);
    // Notify the extension to ungroup and drop any restored (unattached) agent tabs too.
    if (tabs.length > 0) {
      try {
        const connection = this.connectionFor(profileId);
        this.send(connection, { method: "release_tabs", params: { tabIds: tabs } });
      } catch {
        // Disconnected during stop.
      }
    }
    this.changed();
  }

  /**
   * Let go of every tab held by threads whose key starts with `prefix`, idle
   * or not, in every profile (including disconnected saved session snapshots).
   * The tabs stay open for the user.
   */
  async stopThreadsWithPrefix(prefix: string) {
    for (const profile of this.profiles()) {
      const threads = new Set<string>();
      for (const owner of profile.tabOwners.values())
        if (owner.threadId.startsWith(prefix)) threads.add(owner.threadId);
      for (const threadId of profile.lastTabByThread.keys())
        if (threadId.startsWith(prefix)) threads.add(threadId);
      for (const threadId of threads) await this.stop(profile.id, threadId);
    }
    for (const saved of this.savedTabStates.values()) {
      const removedTabs = new Set<number>();
      for (const [tabId, owner] of saved.tabOwners) {
        if (owner.threadId.startsWith(prefix)) {
          saved.tabOwners.delete(tabId);
          removedTabs.add(tabId);
        }
      }
      for (const [threadId, tabId] of saved.lastTabByThread) {
        if (threadId.startsWith(prefix)) {
          saved.lastTabByThread.delete(threadId);
          if (!saved.tabOwners.has(tabId)) removedTabs.add(tabId);
        }
      }
      for (const tabId of removedTabs) saved.agentTabs.delete(tabId);
    }
  }

  /** Ask every profile to reconnect; their sockets close and come back. */
  requestReconnect() {
    for (const connection of this.connections)
      if (connection.profile) this.send(connection, { method: "reconnect" });
  }

  /** The pairing code changed: drop every profile, which must pair again. */
  disconnectAll(reason: string) {
    this.savedTabStates.clear();
    this.connectCounts.clear();
    for (const connection of [...this.connections]) this.reject(connection, CLOSE_REJECTED, reason);
  }

  /** Closes every socket whose extension id (from its Origin, else its hello) fails `keep`. */
  disconnectExtensions(keep: (extensionId: string) => boolean, reason: string) {
    for (const connection of [...this.connections]) {
      const extensionId = connection.profile?.extensionId ?? connection.originExtensionId ?? "";
      if (!keep(extensionId)) {
        if (connection.profile) this.savedTabStates.delete(connection.profile.personKey);
        this.reject(connection, CLOSE_NOT_ALLOWED, reason);
      }
    }
  }

  /** Resolves once a profile is connected, or after `timeoutMs`. */
  waitForProfiles(timeoutMs: number, minimum = 1): Promise<void> {
    if (this.profiles().length >= minimum) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        if (this.profiles().length < minimum) return;
        cleanup();
      };
      const timer = setTimeout(() => cleanup(), timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      this.waiters.add(done);
    });
  }
}

function chromeErrorText(error: unknown): string {
  const text =
    typeof error === "string"
      ? error
      : typeof (error as { message?: unknown })?.message === "string"
        ? (error as { message: string }).message
        : "Chrome reported an error.";
  return text.slice(0, 500);
}
