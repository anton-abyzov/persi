export interface ClerkSignInProps {
  forceRedirectUrl?: string;
  signUpForceRedirectUrl?: string;
  /**
   * Always true: one "continue" step for a new and a returning person. A new
   * email goes on to create the account in the same modal, and a new Google or
   * Apple identity finishes its sign-up there too (clerk-js otherwise sends
   * those steps to the hosted sign-up page, outside the app). Without it the
   * modal is sign-in only and a new email ends on "Couldn't find your account".
   */
  withSignUp: true;
  /** A switch in a browser fills in the address of the account it opens (2005). */
  initialValues?: { emailAddress: string };
  /**
   * `select_account` for "Add account": Google and other OIDC providers show
   * their account chooser instead of reusing the browser's last sign-in.
   */
  oidcPrompt?: "select_account";
}

/** Clerk's sign-in for another Persi account: the address filled in, or the provider's chooser. */
export function accountSignInProps(
  props: ClerkSignInProps,
  account: { readonly email?: string | null; readonly chooseAccount?: boolean },
): ClerkSignInProps {
  return {
    ...props,
    ...(account.email ? { initialValues: { emailAddress: account.email } } : {}),
    ...(account.chooseAccount ? { oidcPrompt: "select_account" as const } : {}),
  };
}

/** Where to land after signing out: this same page, as after signing in. */
export function resolveClerkSignOutRedirectUrl(href: string, isElectron: boolean): string {
  return resolveClerkSignInProps(href, isElectron).forceRedirectUrl ?? href;
}

export function resolveClerkSignInProps(href: string, isElectron: boolean): ClerkSignInProps {
  if (isElectron) {
    // Electron routes through the hash, so reset any Clerk virtual pathname without losing the Studio page.
    const redirectUrl = new URL(href);
    redirectUrl.pathname = "/";
    redirectUrl.search = "";

    return {
      forceRedirectUrl: redirectUrl.toString(),
      signUpForceRedirectUrl: redirectUrl.toString(),
      withSignUp: true,
    };
  }
  // A sign-up inside the modal follows its own redirect target; without one
  // Clerk falls back to the URL the modal was opened from.
  return { forceRedirectUrl: href, signUpForceRedirectUrl: href, withSignUp: true };
}
