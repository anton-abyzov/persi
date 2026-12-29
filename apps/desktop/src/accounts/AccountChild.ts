// @effect-diagnostics globalTimers:off -- Answers a pipe outside any Effect fiber; the hard exit must run even when the runtime hangs.
import type { DesktopAccountsState } from "@specweave-studio/contracts";

import {
  readHubMessage,
  type AccountRequest,
  type AccountResponse,
  type AccountWindowPlacement,
  type ChildMessage,
} from "./hubProtocol.ts";

export interface AccountChildDependencies {
  readonly pipe: {
    readonly send: (message: ChildMessage) => void;
    readonly onMessage: (listener: (raw: unknown) => void) => void;
    readonly onDisconnect: (listener: () => void) => void;
  };
  readonly own: {
    readonly show: (placement: AccountWindowPlacement | null) => Promise<void>;
    readonly hide: () => void;
    readonly publish: (state: DesktopAccountsState) => void;
    readonly openLink: (url: string) => void;
    readonly signOut: () => void;
    readonly holdIdle: () => Promise<boolean>;
    readonly releaseIdle: () => void;
    readonly quit: () => void;
    readonly exit: () => void;
  };
  readonly hardExitMs?: number;
}

/** The pipe's end in an extra account's process: does what the hub says and asks it for the rest. */
export class AccountChild {
  private readonly deps: AccountChildDependencies;
  private readonly waiting = new Map<number, (response: AccountResponse | null) => void>();
  private counter = 0;
  private stopping = false;
  private current: DesktopAccountsState = { accounts: [], canAdd: false, adding: false };

  constructor(deps: AccountChildDependencies) {
    this.deps = deps;
    deps.pipe.onMessage((raw) => this.receive(raw));
    // The main account's process is gone, crashed or not: nothing may run on without it.
    deps.pipe.onDisconnect(() => this.stop());
  }

  get state(): DesktopAccountsState {
    return this.current;
  }

  /**
   * Off to the hub with a quit the person asked for, which ends every account: true when it
   * was sent. One the hub asked for, or one of this process's own (`ownQuit`), ends here.
   */
  quitThroughHub(ownQuit: boolean): boolean {
    if (this.stopping || ownQuit) return false;
    void this.request({ _tag: "quit-all" });
    return true;
  }

  /** Null when the hub is gone. */
  request(body: AccountRequest): Promise<AccountResponse | null> {
    if (this.stopping) return Promise.resolve(null);
    this.counter += 1;
    const request = this.counter;
    return new Promise((resolve) => {
      this.waiting.set(request, resolve);
      this.tell({ _tag: "request", request, body });
    });
  }

  tell(message: ChildMessage): void {
    try {
      this.deps.pipe.send(message);
    } catch {
      // The disconnect that follows ends this process.
    }
  }

  private receive(raw: unknown): void {
    const message = readHubMessage(raw);
    if (message === null) return;
    const { own } = this.deps;
    switch (message._tag) {
      case "state":
        this.current = message.state;
        own.publish(message.state);
        return;
      case "show":
        // No answer when it fails: the hub keeps the other account on screen.
        void own.show(message.placement).then(
          () => this.tell({ _tag: "shown" }),
          () => undefined,
        );
        return;
      case "hide":
        own.hide();
        return;
      case "link":
        own.openLink(message.url);
        return;
      case "sign-out":
        own.signOut();
        return;
      case "idle-hold": {
        const { request } = message;
        void own.holdIdle().then(
          (idle) => this.tell({ _tag: "idle-held", request, idle }),
          () => this.tell({ _tag: "idle-held", request, idle: false }),
        );
        return;
      }
      case "idle-release":
        own.releaseIdle();
        return;
      case "response": {
        const answer = this.waiting.get(message.request);
        this.waiting.delete(message.request);
        answer?.(message.response);
        return;
      }
      case "stop":
        this.stop();
        return;
    }
  }

  private stop(): void {
    if (this.stopping) return;
    this.stopping = true;
    for (const answer of this.waiting.values()) answer(null);
    this.waiting.clear();
    setTimeout(this.deps.own.exit, this.deps.hardExitMs ?? 10_000).unref();
    this.deps.own.quit();
  }
}
