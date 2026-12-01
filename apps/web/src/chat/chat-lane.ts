/**
 * The column the conversation is read in: centred, 46rem at most, with its own gutter.
 *
 * Shared by the transcript and by the placeholder drawn while it loads, so the two cannot drift.
 * The thread details card keeps only this lane clear of itself (`right-panel.css`); anything in the
 * chat column drawn wider than the lane runs under the card.
 */
export const CHAT_LANE = "mx-auto w-full max-w-[46rem] px-5";
