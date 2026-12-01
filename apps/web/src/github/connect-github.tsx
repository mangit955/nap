"use client";

import Link from "next/link";
import { BUTTON } from "../settings/settings-ui.tsx";
import { GithubIcon } from "../ui/icons.tsx";
import { GuestSignIn } from "./guest-sign-in.tsx";

/** What a guest sees in place of any Connections page: connections need a permanent account. */
export function ConnectGitHub() {
  return (
    <main className="flex min-h-dvh items-center justify-center bg-surface px-4 py-16 text-ink">
      <section
        aria-labelledby="connect-github-title"
        className="nap-pop w-full max-w-md rounded-2xl border border-edge bg-panel shadow-raised-drop"
      >
        <div className="flex items-start gap-4 px-6 pt-6 pb-5">
          <span
            aria-hidden="true"
            className="grid size-10 shrink-0 place-items-center rounded-full border border-edge bg-field text-ink"
          >
            <GithubIcon className="size-5" />
          </span>
          <div className="min-w-0 flex-1 pt-0.5">
            <h1 id="connect-github-title" className="text-[15px] font-medium text-ink">
              Connect GitHub
            </h1>
            <p className="mt-0.5 text-[13px] text-muted">
              Open pull requests, and answer review comments and CI failures.
            </p>
          </div>
        </div>
        <GuestSignIn
          dismiss={
            <Link href="/dashboard" className={BUTTON}>
              Back to workspace
            </Link>
          }
        />
      </section>
    </main>
  );
}
