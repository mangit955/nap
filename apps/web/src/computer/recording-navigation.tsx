"use client";
import { createContext } from "react";

/**
 * The workspace owns the viewer and resolves a test's turn against its existing event log. It also
 * owns the recording's address, which a result card needs for its thumbnail: the recording's own
 * first frame, drawn by the browser from the same authenticated URL the viewer plays.
 */
export const RecordingNavigation = createContext<
  { watch: (turnId: string) => void; videoUrl: (turnId: string) => string } | undefined
>(undefined);
