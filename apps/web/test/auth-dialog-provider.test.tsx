import { act, createElement } from "react";
import { afterEach, expect, test, vi } from "vitest";

import { renderClientComponent } from "./render-client-component";

const mocks = vi.hoisted(() => ({
  pathname: "/",
  segment: null as string | null,
  authPanelProps: null as Record<string, unknown> | null,
  authDialogProps: null as {
    onOpenChange?: (open: boolean) => void;
    description?: string;
    onCompleted?: (payload: {
      inviteCode: string;
      joinUrl: string;
      launchConsentGranted?: boolean;
      stage: string;
    }) => Promise<void> | void;
    open?: boolean;
    requireLaunchConsentOnCompletion?: boolean;
    title?: string;
  } | null,
  sessionInvalidationListener: null as null | ((
    source:
      | "same-document"
      | "same-document-clear"
      | "same-document-expired"
      | "cross-document"
      | "cross-document-clear"
  ) => void),
}));

vi.mock("next/navigation", async (importOriginal) => ({
  ...await importOriginal<typeof import("next/navigation")>(),
  usePathname: () => mocks.pathname,
  useSelectedLayoutSegment: () => mocks.segment,
}));

vi.mock("@/src/components/hosted-onboarding/hosted-first-party-auth-panel", () => ({
  HostedFirstPartyAuthPanel: (props: Record<string, unknown>) => {
    mocks.authPanelProps = props;
    return null;
  },
}));

vi.mock("next/image", () => ({
  default: ({ alt, src }: { alt?: string; src: string }) =>
    createElement("img", { alt: alt ?? "", src }),
}));

vi.mock("@/src/components/hosted-onboarding/auth-dialog", () => ({
  AuthDialog(props: {
    description?: string;
    onCompleted?: (payload: {
      inviteCode: string;
      joinUrl: string;
      launchConsentGranted?: boolean;
      stage: string;
    }) => Promise<void> | void;
    open?: boolean;
    requireLaunchConsentOnCompletion?: boolean;
    title?: string;
  }) {
    mocks.authDialogProps = props;
    return props.open
      ? createElement(
          "button",
          {
            type: "button",
            onClick: () =>
              void props.onCompleted?.({
                inviteCode: "invite-code",
                joinUrl: "/join/invite-code",
                stage: "active",
              }),
          },
          "Complete auth",
        )
      : null;
  },
}));

vi.mock("@/src/lib/browser-vault/session-invalidation", () => ({
  subscribeBrowserVaultSessionInvalidation(listener: (
    source:
      | "same-document"
      | "same-document-clear"
      | "same-document-expired"
      | "cross-document"
      | "cross-document-clear"
  ) => void) {
    mocks.sessionInvalidationListener = listener;
    return () => {
      if (mocks.sessionInvalidationListener === listener) {
        mocks.sessionInvalidationListener = null;
      }
    };
  },
}));

const desktopMatchMedia: typeof window.matchMedia = (query) => ({
  addEventListener: () => {},
  addListener: () => {},
  dispatchEvent: () => false,
  matches: false,
  media: query,
  onchange: null,
  removeEventListener: () => {},
  removeListener: () => {},
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  mocks.authDialogProps = null;
  mocks.sessionInvalidationListener = null;
  mocks.pathname = "/";
  mocks.segment = null;
});

test("dashboard sign-in opens on entry, respects dismissal, and opens on another page", async () => {
  const { AuthProvider } = await import(
    "@/src/components/hosted-onboarding/auth-dialog-provider"
  );
  const view = () => createElement(AuthProvider, { authenticated: false });
  const rendered = await renderClientComponent(view(), { requireButton: false });
  expect(mocks.authDialogProps?.open).toBe(false);

  mocks.segment = "(dashboard)";
  mocks.pathname = "/patterns";
  await rendered.rerender(view());
  expect(mocks.authDialogProps?.open).toBe(true);

  await act(async () => mocks.authDialogProps?.onOpenChange?.(false));
  await rendered.rerender(view());
  expect(mocks.authDialogProps?.open).toBe(false);

  mocks.pathname = "/home";
  await rendered.rerender(view());
  expect(mocks.authDialogProps?.open).toBe(true);
  await rendered.cleanup();
});

test.each([
  { authenticated: false, authenticationStatus: "ready" as const, segment: "(dashboard)", opens: true },
  { authenticated: true, authenticationStatus: "ready" as const, segment: "(dashboard)", opens: false },
  { authenticated: false, authenticationStatus: "unavailable" as const, segment: "(dashboard)", opens: false },
  { authenticated: false, authenticationStatus: "ready" as const, segment: "design", opens: false },
])("automatic sign-in respects session and route: %j", async ({ segment, opens, ...props }) => {
  const { AuthProvider } = await import(
    "@/src/components/hosted-onboarding/auth-dialog-provider"
  );
  mocks.segment = segment;
  const rendered = await renderClientComponent(
    createElement(AuthProvider, props),
    { requireButton: false },
  );
  expect(mocks.authDialogProps?.open).toBe(opens);
  await rendered.cleanup();
});

test.each(["/home", "/experiments/example"])(
  "dashboard sign-in resumes the full current URL: %s",
  async (pathname) => {
    const { AuthProvider } = await import(
      "@/src/components/hosted-onboarding/auth-dialog-provider"
    );
    mocks.segment = "(dashboard)";
    mocks.pathname = pathname;
    const href = `https://join.example.test${pathname}?view=recent#details`;
    const rendered = await renderClientComponent(
      createElement(AuthProvider, { authenticated: false }),
      { location: { href, origin: "https://join.example.test", pathname, search: "?view=recent", hash: "#details" } },
    );
    await act(async () => {
      rendered.button.dispatchEvent(new rendered.window.Event("click", { bubbles: true }));
    });
    expect(rendered.reload).toHaveBeenCalledTimes(1);
    expect(rendered.assign).not.toHaveBeenCalled();
    expect(rendered.window.location.href).toBe(href);
    await rendered.cleanup();
  },
);

test("dashboard sign-in keeps incomplete onboarding on its join route", async () => {
  const { AuthProvider } = await import(
    "@/src/components/hosted-onboarding/auth-dialog-provider"
  );
  mocks.segment = "(dashboard)";
  const rendered = await renderClientComponent(
    createElement(AuthProvider, { authenticated: false }),
  );
  await act(async () => mocks.authDialogProps?.onCompleted?.({
    inviteCode: "invite-code",
    joinUrl: "/join/invite-code",
    stage: "verify",
  }));
  expect(rendered.assign).toHaveBeenCalledWith("/join/invite-code");
  expect(rendered.reload).not.toHaveBeenCalled();
  await rendered.cleanup();
});

test("AuthProvider reloads a document that receives a cross-tab session transition", async () => {
  const { AuthProvider } = await import(
    "@/src/components/hosted-onboarding/auth-dialog-provider"
  );
  const assign = vi.fn();
  const reload = vi.fn();
  const rendered = await renderClientComponent(
    createElement(AuthProvider, { authenticated: true }),
    { requireButton: false },
  );

  Object.defineProperty(rendered.window, "location", {
    configurable: true,
    value: {
      assign,
      hash: "",
      href: "https://join.example.test/home",
      origin: "https://join.example.test",
      pathname: "/home",
      reload,
      search: "",
    },
  });

  await act(async () => {
    mocks.sessionInvalidationListener?.("same-document");
  });
  expect(reload).not.toHaveBeenCalled();

  await act(async () => {
    mocks.sessionInvalidationListener?.("cross-document-clear");
  });
  expect(reload).not.toHaveBeenCalled();

  await act(async () => {
    mocks.sessionInvalidationListener?.("same-document-expired");
  });
  expect(reload).toHaveBeenCalledTimes(1);

  await act(async () => {
    mocks.sessionInvalidationListener?.("cross-document");
  });
  expect(reload).toHaveBeenCalledTimes(2);
  expect(assign).not.toHaveBeenCalled();

  await rendered.cleanup();
});

test.each([
  ["/connect", true],
  ["/connect#deviceConnectIntent=dc_12345678901234567890123456789012&connectSource=whoop", true],
  ["/records", true],
  ["/records/connect", false],
  ["/records/connect?launch=clinical-records", true],
  ["/computer/handoff/sample-token", true],
  ["/settings?startGroup=payment_method_saved#subscription", true],
  ["/settings?usageCheckout=success&usagePurchase=hucp_abcdefghijklmnop#subscription", true],
  ["/settings?action=start_pulse_now", false],
  ["/compare", false],
  ["/settings?usageRecovery=true#subscription", true],
  ["/settings?usageRecovery=true&context=extra#subscription", false],
  ["/settings?usageRecovery=true&usageRecovery=true#subscription", false],
  ["/settings?familyRecovery=true#family", true],
  ["/settings?familyRecovery=true#subscription", false],
  ["/settings?familyRecovery=true&context=extra#family", false],
  ["/settings?familyRecovery=true&familyRecovery=true#family", false],
  ["/settings?familyInviteReturn=%2Ffamily%2Faccept%2Fcurrent_username_invite#subscription", true],
  ["/settings?familyInviteReturn=https%3A%2F%2Fexample.test%2Ffamily%2Faccept%2Finvite_123#subscription", false],
  ["/settings?familyInviteReturn=%2Ffamily%2Faccept%2Finvite%20123#subscription", false],
  ["/settings?familyInviteReturn=%2Ffamily%2Faccept%2Finvite_123&familyInviteReturn=%2Ffamily%2Faccept%2Finvite_456#subscription", false],
  ["/settings?planUpdate=launch_edge_monthly#subscription", true],
  ["/settings?planUpdate=launch_monthly#subscription", true],
  ["/settings?planUpdate=canceled#subscription", true],
  ["/settings?planUpdate=launch_group_monthly#subscription", false],
  ["/settings?planUpdate=edge#subscription", false],
  ["/settings?planUpdate=launch_edge_monthly&planUpdate=canceled#subscription", false],
] as const)("sign-in completion at %s resumes the same document: %s", async (path, resumes) => {
  const { AuthProvider, useAuth } = await import("@/src/components/hosted-onboarding/auth-dialog-provider");
  function SignInButton() {
    const { openAuthDialog } = useAuth();
    return <button onClick={openAuthDialog}>Sign in</button>;
  }

  const url = new URL(path, "https://join.example.test");
  const rendered = await renderClientComponent(
    <AuthProvider authenticated={false}><SignInButton /></AuthProvider>,
    { location: { href: url.href, origin: url.origin, pathname: url.pathname, search: url.search, hash: url.hash } },
  );
  try {
    await act(async () => {
      rendered.button.dispatchEvent(new rendered.window.Event("click", { bubbles: true }));
    });
    const complete = Array.from(rendered.container.querySelectorAll("button")).find(
      (button) => button.textContent === "Complete auth",
    );
    if (!complete) throw new Error("Sign-in dialog did not open");
    await act(async () => {
      complete.dispatchEvent(new rendered.window.Event("click", { bubbles: true }));
    });

    if (resumes) {
      expect(rendered.window.location.href).toBe(url.href);
      expect(rendered.reload).toHaveBeenCalledOnce();
      expect(rendered.assign).not.toHaveBeenCalled();
    } else {
      expect(rendered.assign).toHaveBeenCalledWith("/home");
      expect(rendered.reload).not.toHaveBeenCalled();
    }
  } finally {
    await rendered.cleanup();
  }
});

test("AuthProvider resumes a scrubbed Clinical Records connect intent after sign-in", async () => {
  const { AuthProvider, useAuth } = await import(
    "@/src/components/hosted-onboarding/auth-dialog-provider"
  );
  const { takeClinicalRecordsConnectIntentFromBrowser } = await import(
    "@/src/lib/clinical-records/browser-connect-intent"
  );
  const claim = `cr_${"a".repeat(32)}`;

  function OpenAuthButton() {
    const { openAuthDialog } = useAuth();
    return createElement(
      "button",
      { type: "button", onClick: openAuthDialog },
      "Sign in",
    );
  }

  const rendered = await renderClientComponent(
    createElement(
      AuthProvider,
      { authenticated: false },
      createElement(OpenAuthButton),
    ),
    {
      location: {
        hash: `#clinicalRecordsIntent=${claim}`,
        href: `https://join.example.test/records/connect#clinicalRecordsIntent=${claim}`,
        origin: "https://join.example.test",
        pathname: "/records/connect",
        search: "",
      },
    },
  );

  expect(takeClinicalRecordsConnectIntentFromBrowser({
    preserveForAuthReload: true,
  })).toBe(claim);
  const stagedState = rendered.replaceState.mock.lastCall?.[0];
  Object.defineProperty(rendered.window.history, "state", {
    configurable: true,
    value: stagedState,
  });
  rendered.window.location.hash = "";
  rendered.window.location.href = "https://join.example.test/records/connect";

  await act(async () => {
    rendered.button.dispatchEvent(new rendered.window.Event("click", { bubbles: true }));
  });
  await act(async () => {
    await mocks.authDialogProps?.onCompleted?.({
      inviteCode: "invite-code",
      joinUrl: "/join/invite-code",
      stage: "active",
    });
  });

  expect(rendered.reload).toHaveBeenCalledTimes(1);
  expect(rendered.assign).not.toHaveBeenCalled();

  await rendered.cleanup();
});

test("AuthProvider resumes privacy-only authentication without consent or stage gating", async () => {
  const { AuthProvider, useAuth } = await import(
    "@/src/components/hosted-onboarding/auth-dialog-provider"
  );
  const assign = vi.fn();
  const reload = vi.fn();

  function OpenAuthButton() {
    const { openDataPrivacyAuthDialog } = useAuth();
    return createElement(
      "button",
      {
        type: "button",
        onClick: openDataPrivacyAuthDialog,
      },
      "Sign in",
    );
  }

  const rendered = await renderClientComponent(
    createElement(AuthProvider, {
      authenticated: false,
    }, createElement(OpenAuthButton)),
  );

  Object.defineProperty(rendered.window, "location", {
    configurable: true,
    value: {
      assign,
      hash: "",
      href: "https://join.example.test/settings/data-privacy",
      origin: "https://join.example.test",
      pathname: "/settings/data-privacy",
      reload,
      search: "",
    },
  });

  await act(async () => {
    rendered.button.dispatchEvent(new rendered.window.Event("click", { bubbles: true }));
  });

  const completeButton = Array.from(rendered.container.querySelectorAll("button")).find(
    (button) => button.textContent === "Complete auth",
  );
  expect(completeButton).toBeTruthy();
  expect(mocks.authDialogProps).toMatchObject({
    description:
      "Use the email address or phone number already linked to your Murph account.",
    requireLaunchConsentOnCompletion: false,
    title: "Log in to manage your data",
  });

  await act(async () => {
    await mocks.authDialogProps?.onCompleted?.({
      inviteCode: "invite-code",
      joinUrl: "/join/invite-code",
      launchConsentGranted: false,
      stage: "checkout",
    });
  });

  expect(reload).toHaveBeenCalledTimes(1);
  expect(assign).not.toHaveBeenCalled();

  await rendered.cleanup();
});

test("AuthProvider can re-authenticate an already signed-in page and reload the current URL", async () => {
  const { AuthProvider, useAuth } = await import(
    "@/src/components/hosted-onboarding/auth-dialog-provider"
  );
  const assign = vi.fn();
  const reload = vi.fn();

  function OpenAuthButton() {
    const { openAuthDialog } = useAuth();
    return createElement(
      "button",
      {
        type: "button",
        onClick: openAuthDialog,
      },
      "Sign in again",
    );
  }

  const rendered = await renderClientComponent(
    createElement(AuthProvider, {
      authenticated: true,
    }, createElement(OpenAuthButton)),
  );

  Object.defineProperty(rendered.window, "location", {
    configurable: true,
    value: {
      assign,
      hash: "",
      href: "https://join.example.test/settings",
      origin: "https://join.example.test",
      pathname: "/settings",
      reload,
      search: "",
    },
  });

  await act(async () => {
    rendered.button.dispatchEvent(new rendered.window.Event("click", { bubbles: true }));
  });

  const completeButton = Array.from(rendered.container.querySelectorAll("button")).find(
    (button) => button.textContent === "Complete auth",
  );
  expect(completeButton).toBeTruthy();

  await act(async () => {
    completeButton?.dispatchEvent(new rendered.window.Event("click", { bubbles: true }));
  });

  expect(reload).toHaveBeenCalledTimes(1);
  expect(assign).not.toHaveBeenCalled();

  await rendered.cleanup();
});

test("ComputerHandoffAuthRequiredState keeps sign-in on the page", async () => {
  const { AuthProvider } = await import(
    "@/src/components/hosted-onboarding/auth-dialog-provider"
  );
  const { ComputerHandoffAuthRequiredState } = await import(
    "@/src/components/computer-use/computer-handoff-auth-required"
  );

  const rendered = await renderClientComponent(
    createElement(AuthProvider, {
      authenticated: false,
    }, createElement(ComputerHandoffAuthRequiredState)),
    {
      location: {
        href: "https://join.example.test/computer/handoff/token",
        origin: "https://join.example.test",
        pathname: "/computer/handoff/token",
      },
      requireButton: false,
    },
  );

  expect(rendered.container.textContent).toContain("Sign in to finish this step.");
  expect(mocks.authPanelProps?.methods).toEqual(["phone"]);
  expect(mocks.authPanelProps?.requireLaunchConsentOnCompletion).toBe(true);
  expect(mocks.authDialogProps?.open).toBe(false);

  await rendered.cleanup();
});

test("Settings signs in on its own page, with no dialog over it", async () => {
  const { AuthProvider } = await import(
    "@/src/components/hosted-onboarding/auth-dialog-provider"
  );
  mocks.segment = "(dashboard)";
  mocks.pathname = "/settings";

  const rendered = await renderClientComponent(
    createElement(AuthProvider, { authenticated: false }),
    { requireButton: false },
  );

  expect(mocks.authDialogProps?.open).toBe(false);

  await rendered.cleanup();
});

test("a dashboard link with a device connect intent signs in on its own page", async () => {
  const { AuthProvider } = await import(
    "@/src/components/hosted-onboarding/auth-dialog-provider"
  );
  const claim = `dc_${"a".repeat(32)}`;
  mocks.segment = "(dashboard)";
  mocks.pathname = "/connect";

  const rendered = await renderClientComponent(
    createElement(AuthProvider, { authenticated: false }),
    {
      location: {
        hash: `#deviceConnectIntent=${claim}&connectSource=whoop`,
        href: `https://join.example.test/connect#deviceConnectIntent=${claim}&connectSource=whoop`,
        origin: "https://join.example.test",
        pathname: "/connect",
        search: "",
      },
      requireButton: false,
    },
  );

  expect(mocks.authDialogProps?.open).toBe(false);

  await rendered.cleanup();
});

test.each([
  ["no fragment", ""],
  ["a source card fragment", "#whoop"],
  ["a malformed claim", "#deviceConnectIntent=not-a-claim&connectSource=whoop"],
  ["no source", `#deviceConnectIntent=dc_${"a".repeat(32)}`],
])("the ordinary Connect hub keeps its sign-in dialog with %s", async (_label, hash) => {
  const { AuthProvider } = await import(
    "@/src/components/hosted-onboarding/auth-dialog-provider"
  );
  mocks.segment = "(dashboard)";
  mocks.pathname = "/connect";

  const rendered = await renderClientComponent(
    createElement(AuthProvider, { authenticated: false }),
    {
      location: {
        hash,
        href: `https://join.example.test/connect${hash}`,
        origin: "https://join.example.test",
        pathname: "/connect",
        search: "",
      },
      requireButton: false,
    },
  );

  expect(mocks.authDialogProps?.open).toBe(true);

  await rendered.cleanup();
});

test("sign-in on a device connect link returns to the same URL, fragment included", async () => {
  const { AuthProvider, useAuth } = await import(
    "@/src/components/hosted-onboarding/auth-dialog-provider"
  );
  const claim = `dc_${"b".repeat(32)}`;
  const hash = `#deviceConnectIntent=${claim}&connectSource=whoop`;
  mocks.segment = "(dashboard)";
  mocks.pathname = "/connect";

  let pageCompletion: unknown;
  function CompleteOnPage() {
    pageCompletion = useAuth().completeAuthentication;
    return null;
  }

  const rendered = await renderClientComponent(
    createElement(
      AuthProvider,
      { authenticated: false },
      createElement(CompleteOnPage),
    ),
    {
      location: {
        hash,
        href: `https://join.example.test/connect${hash}`,
        origin: "https://join.example.test",
        pathname: "/connect",
        search: "",
      },
      requireButton: false,
    },
  );

  // The form on the page finishes through the dialog's own handler.
  expect(pageCompletion).toBe(mocks.authDialogProps?.onCompleted);
  await act(async () => {
    await mocks.authDialogProps?.onCompleted?.({
      inviteCode: "invite-code",
      joinUrl: "/join/invite-code",
      stage: "active",
    });
  });

  expect(rendered.reload).toHaveBeenCalledTimes(1);
  expect(rendered.assign).not.toHaveBeenCalled();

  await rendered.cleanup();
});

test("sign-in on a records link returns to the same URL with extra parameters", async () => {
  const { AuthProvider } = await import(
    "@/src/components/hosted-onboarding/auth-dialog-provider"
  );
  mocks.pathname = "/records/connect";

  const rendered = await renderClientComponent(
    createElement(AuthProvider, { authenticated: false }),
    {
      location: {
        hash: "#portal",
        href: "https://join.example.test/records/connect?launch=clinical-records&utm_source=chat#portal",
        origin: "https://join.example.test",
        pathname: "/records/connect",
        search: "?launch=clinical-records&utm_source=chat",
      },
      requireButton: false,
    },
  );

  await act(async () => {
    await mocks.authDialogProps?.onCompleted?.({
      inviteCode: "invite-code",
      joinUrl: "/join/invite-code",
      stage: "active",
    });
  });

  expect(rendered.reload).toHaveBeenCalledTimes(1);
  expect(rendered.assign).not.toHaveBeenCalled();

  await rendered.cleanup();
});

test("AuthProvider reloads plain home so it can read canonical onboarding state", async () => {
  const { AuthProvider, useAuth } = await import(
    "@/src/components/hosted-onboarding/auth-dialog-provider"
  );
  const assign = vi.fn();

  function OpenAuthButton() {
    const { openAuthDialog } = useAuth();
    return createElement(
      "button",
      {
        type: "button",
        onClick: openAuthDialog,
      },
      "Sign up",
    );
  }

  const rendered = await renderClientComponent(
    createElement(AuthProvider, {
      authenticated: false,
    }, createElement(OpenAuthButton)),
  );

  Object.defineProperty(rendered.window, "location", {
    configurable: true,
    value: {
      assign,
      hash: "",
      href: "https://join.example.test/home",
      origin: "https://join.example.test",
      pathname: "/home",
      search: "",
    },
  });

  await act(async () => {
    rendered.button.dispatchEvent(new rendered.window.Event("click", { bubbles: true }));
  });

  await act(async () => {
    await mocks.authDialogProps?.onCompleted?.({
      inviteCode: "invite-code",
      joinUrl: "/join/invite-code",
      stage: "active",
    });
  });

  expect(assign).toHaveBeenCalledWith("https://join.example.test/home");

  await rendered.cleanup();
});


test.each(["active", "checkout"])("AuthProvider resumes the native account-settings entry after %s login", async (stage) => {
  const { AuthProvider } = await import("@/src/components/hosted-onboarding/auth-dialog-provider");
  const reload = vi.fn();
  const assign = vi.fn();
  const rendered = await renderClientComponent(createElement(AuthProvider, { authenticated: false }), { requireButton: false });
  Object.defineProperty(rendered.window, "location", {
    configurable: true,
    value: {
      assign, reload, hash: "", origin: "https://join.example.test", pathname: "/settings/accounts",
      href: "https://join.example.test/settings/accounts?companion=ios", search: "?companion=ios",
    },
  });
  await act(async () => { await mocks.authDialogProps?.onCompleted?.({
    inviteCode: "synthetic-invite", joinUrl: "/join/synthetic-invite", stage,
  }); });
  expect(reload).toHaveBeenCalledOnce();
  expect(assign).not.toHaveBeenCalled();
  await rendered.cleanup();
});

test.each(["active", "checkout"])("AuthProvider resumes the health-data Settings entry after %s login", async (stage) => {
  mocks.pathname = "/settings";
  const { AuthProvider } = await import("@/src/components/hosted-onboarding/auth-dialog-provider");
  const reload = vi.fn();
  const assign = vi.fn();
  const rendered = await renderClientComponent(createElement(AuthProvider, { authenticated: false }), { requireButton: false });
  expect(mocks.authDialogProps?.requireLaunchConsentOnCompletion).toBe(false);
  Object.defineProperty(rendered.window, "location", {
    configurable: true,
    value: {
      assign, reload, hash: "#data-privacy", origin: "https://join.example.test", pathname: "/settings",
      href: "https://join.example.test/settings#data-privacy", search: "",
    },
  });
  await act(async () => { await mocks.authDialogProps?.onCompleted?.({
    inviteCode: "synthetic-invite", joinUrl: "/join/synthetic-invite", stage,
  }); });
  expect(reload).toHaveBeenCalledOnce();
  expect(assign).not.toHaveBeenCalled();
  await rendered.cleanup();
});
