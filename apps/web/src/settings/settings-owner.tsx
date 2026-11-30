"use client";

/**
 * Whose settings are on screen, for the pages that remember what they last read
 * (`api/remembered-reads.ts`) and must recall it only for the same person.
 *
 * Given by `SettingsFrame`, which has the session, and keyed by it there, so a page mounted when
 * somebody else signs in (in another tab) starts over instead of keeping the last person's
 * answer. A page outside the frame — a test, say — has no owner, and remembers nothing.
 */

import { createContext, type ReactNode, useContext } from "react";

const Owner = createContext<string | undefined>(undefined);

export function SettingsOwner({ id, children }: { id: string; children: ReactNode }) {
  return <Owner.Provider value={id}>{children}</Owner.Provider>;
}

/** The signed-in user's id, or undefined outside the settings frame. */
export function useSettingsOwner(): string | undefined {
  return useContext(Owner);
}
