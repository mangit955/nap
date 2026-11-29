import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What `/sign-in` says when a Google or GitHub sign-in comes back refused.
 *
 * The API sends every OAuth failure here as `?error=<code>` (`onAPIError.errorURL` in
 * `apps/api/src/auth/auth.ts`). Rendered through the real page and the real form, because the
 * failure this pins was a page that read the parameter nowhere: the form came back looking as
 * though the button had done nothing.
 *
 * The notice is a `status` paragraph, which takes its accessible name from the author rather
 * than its content, so it is found by role and matched on what it says.
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

vi.mock("../../../auth/client.ts", () => ({
  AFTER_SIGN_IN: "/welcome",
  AFTER_DEMO_SIGN_IN: "/dashboard",
  returnTo: (path: string) => path,
  authClient: {
    useSession: () => ({ data: null, isPending: false }),
    getSession: vi.fn(),
    signIn: { email: vi.fn(), social: vi.fn(), anonymous: vi.fn() },
    signUp: { email: vi.fn() },
  },
}));

vi.mock("../../../api/credentialed-fetch.ts", () => ({
  credentialedFetch: () =>
    Promise.resolve(new Response(JSON.stringify({ socialProviders: ["google", "github"] }))),
}));

const { default: Page } = await import("./page.tsx");

async function renderWith(params: Record<string, string>) {
  render(await Page({ searchParams: Promise.resolve(params) }));
  // The form's controls are held until the providers lookup answers; once they are shown the
  // only status left on the page is the notice, if there is one.
  await vi.waitFor(() => expect(screen.getByLabelText("Email")).toBeVisible());
}

function notice() {
  return screen.getByRole("status");
}

beforeEach(() => {
  window.history.replaceState(null, "", "/sign-in");
});

describe("/sign-in after a refused social sign-in", () => {
  it("explains an email that already has an account, and names the way in", async () => {
    await renderWith({ error: "account_not_linked" });

    expect(notice()).toHaveTextContent(/an account with this email already exists/i);
    expect(notice()).toHaveTextContent(/email and password/i);
  });

  it.each(["state_mismatch", "state_not_found", "state_invalid"])(
    "says %s could not be finished in this browser",
    async (code) => {
      await renderWith({ error: code });

      expect(notice()).toHaveTextContent(/this browser/i);
      expect(notice()).toHaveTextContent(/try again/i);
    },
  );

  it("says a cancelled sign-in was cancelled, not that it failed", async () => {
    // What the provider sends back when the person presses Cancel on its consent screen.
    await renderWith({ error: "access_denied" });

    expect(notice()).toHaveTextContent(/cancelled/i);
  });

  it("gives an unknown code the generic notice without echoing it", async () => {
    await renderWith({ error: "unable_to_get_user_info", error_description: "provider said no" });

    expect(notice()).toHaveTextContent(/didn't finish/i);
    expect(notice().textContent).not.toMatch(/unable_to_get_user_info|provider said no/);
  });

  it("does not name a provider it cannot know", async () => {
    // The redirect carries no provider, and either one could have sent it.
    await renderWith({ error: "something_new" });

    expect(notice().textContent).not.toMatch(/google|github/i);
  });

  it.each(["account_not_linked", "state_mismatch", "access_denied", "something_new"])(
    "does not blame the password for %s",
    async (code) => {
      // The password was never asked for. Telling somebody it was wrong sends them off to reset
      // one that was fine.
      await renderWith({ error: code });

      expect(notice().textContent).not.toMatch(
        /(wrong|incorrect|invalid) password|password.*(wrong|incorrect|didn't match)/i,
      );
    },
  );

  it("shows no notice when there is no code", async () => {
    await renderWith({});

    expect(screen.queryByRole("status")).toBeNull();
  });

  it("still explains an expired session", async () => {
    await renderWith({ expired: "1" });

    expect(notice()).toHaveTextContent(/session expired/i);
  });
});
