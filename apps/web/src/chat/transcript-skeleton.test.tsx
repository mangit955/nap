import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { CHAT_LANE } from "./chat-lane.ts";
import { ChatTranscript } from "./chat-transcript.tsx";
import { TranscriptSkeleton } from "./transcript-skeleton.tsx";

const laneClasses = CHAT_LANE.split(" ");

it("draws the loading conversation in the transcript's lane, so it stays clear of the details card", () => {
  // A full-width placeholder ran under the thread details card while a project loaded: the card
  // keeps only the lane clear. jsdom lays nothing out, so the lane's classes are what can be read.
  render(<TranscriptSkeleton />);
  const skeleton = screen.getByRole("status", { name: "Loading this conversation" });
  expect([...skeleton.classList]).toEqual(expect.arrayContaining(laneClasses));
});

it("draws the transcript in that same lane", () => {
  render(<ChatTranscript items={[]} />);
  expect([...screen.getByRole("log", { name: "Transcript" }).classList]).toEqual(
    expect.arrayContaining(laneClasses),
  );
});

it("pulses the placeholder as one group, with every block a quiet fill", () => {
  render(<TranscriptSkeleton />);
  const group = screen.getByRole("status").firstElementChild;
  expect(group).toHaveClass("nap-skeleton-group");
  expect(group?.querySelectorAll(".nap-skeleton").length).toBeGreaterThan(0);
});
