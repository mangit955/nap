"use client";

import { useRouter } from "next/navigation";
import { useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { modelOptions } from "../chat/model-options.ts";
import { useModels } from "../chat/use-models.ts";
import { useAppFrame, useNewSessionPress } from "../frame/app-frame-context.ts";
import {
  type DraftSource,
  DraftThreadDetails,
  ThreadDetailsToggle,
  useThreadDetails,
} from "../workspace/thread-details.tsx";
import { usePrefetchWorkspace } from "../workspace/workspace-entry.ts";
import { NewSessionComposer } from "./new-session-composer.tsx";

/**
 * The dashboard proper: the box to start a project, drawn in the frame the `(app)` layout keeps
 * (`AppFrame`), which also holds the sign-in gate and the sidebar. Everything here may assume
 * there is a session behind it.
 */
export function LiveDashboard() {
  const router = useRouter();
  const { user, openKeyPanel, overlay, content, setDetailsCard } = useAppFrame();
  const { models, loading: modelsLoading } = useModels();

  const [draftVersion, setDraftVersion] = useState(0);
  const [draftSource, setDraftSource] = useState<DraftSource | null>(null);
  const [settingsRequest, setSettingsRequest] = useState(0);
  const details = useThreadDetails(`${user.id}:new-session`);
  // The card measures the content area, which decides whether it floats or pops over; the area
  // is the frame's and outlives this page. Before paint, as when the area was this page's own
  // ref: after it, a dashboard opened with the card inline paints it closed first.
  const measure = details.ref;
  useLayoutEffect(() => {
    measure(content);
    return () => measure(null);
  }, [measure, content]);
  const card = details.open ? details.presentation : undefined;
  useLayoutEffect(() => {
    setDetailsCard(card);
    return () => setDetailsCard(undefined);
  }, [card, setDetailsCard]);
  // Both ways out of here — a row, and a new project from the composer — enter the workspace at
  // one static address, fetched now so that leaving costs no request. See `workspace-entry.ts`.
  usePrefetchWorkspace(router);
  // New session, pressed while already here: a fresh composer rather than a navigation.
  useNewSessionPress(() => {
    window.history.replaceState(null, "", "/dashboard");
    sessionStorage.removeItem(`nap.composer.${user.id}`);
    setDraftVersion((version) => version + 1);
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLTextAreaElement>('textarea[aria-label="Describe the app you want"]')
        ?.focus(),
    );
  });

  return (
    // `h-full`, so the composer's lane can centre itself in the content area as it did when this
    // was the area itself.
    <main className="h-full">
      <NewSessionComposer
        key={draftVersion}
        ownerId={user.id}
        models={modelOptions(models)}
        modelsLoading={modelsLoading}
        fallback={models?.fallback ?? undefined}
        defaultEffort={models?.effort}
        onAddKey={openKeyPanel}
        onSourceChange={setDraftSource}
        settingsRequest={settingsRequest}
      />
      {/* Beside the content rather than in it, so the toggle stays put while the content scrolls. */}
      {overlay !== null &&
        createPortal(
          <>
            <ThreadDetailsToggle
              className="t3-icon-button dashboard-details-toggle"
              open={details.open}
              controls={details.id}
              presentation={details.presentation}
              onToggle={details.toggle}
            />
            {details.open && (
              <DraftThreadDetails
                id={details.id}
                source={draftSource}
                presentation={details.presentation}
                onDismiss={details.dismiss}
                onEditSource={() => setSettingsRequest((count) => count + 1)}
              />
            )}
          </>,
          overlay,
        )}
    </main>
  );
}
