"use client";

import { useSearchParams } from "next/navigation";
import { z } from "zod";

/**
 * The composer draft settings was opened from, so every way back returns to it. Anything but a
 * draft id is dropped: the value is written into links.
 */
export function useSettingsDraft(): string | undefined {
  return z.uuid().safeParse(useSearchParams().get("draft")).data;
}
