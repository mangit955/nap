import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SAVE_DEADLINE_MS, useDraftNavigation } from "./use-draft-navigation.ts";

function pendingWrite() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function Page({
  save,
  navigate,
  onError = vi.fn(),
}: {
  save: () => Promise<void> | undefined;
  navigate: (href: string) => void;
  onError?: () => void;
}) {
  useDraftNavigation(save, onError, navigate);
  return <a href="/p/next">Next session</a>;
}

it("holds a real anchor navigation until the latest draft finishes saving", async () => {
  const write = pendingWrite();
  const save = vi.fn(() => write.promise);
  const navigate = vi.fn();
  const view = render(<Page save={async () => {}} navigate={navigate} />);
  view.rerender(<Page save={save} navigate={navigate} />);
  expect(fireEvent.click(screen.getByRole("link"))).toBe(false);
  fireEvent.click(screen.getByRole("link"));
  expect(save).toHaveBeenCalledOnce();
  expect(navigate).not.toHaveBeenCalled();
  await act(async () => write.resolve());
  expect(navigate).toHaveBeenCalledWith(new URL("/p/next", window.location.href).href);
});

it("stays on the page after a failed save and permits retry", async () => {
  const save = vi
    .fn()
    .mockRejectedValueOnce(new Error("Storage full"))
    .mockResolvedValue(undefined);
  const navigate = vi.fn();
  const onError = vi.fn();
  render(<Page save={save} navigate={navigate} onError={onError} />);
  fireEvent.click(screen.getByRole("link"));
  await waitFor(() => expect(onError).toHaveBeenCalledOnce());
  expect(navigate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("link"));
  await waitFor(() => expect(navigate).toHaveBeenCalledOnce());
});

it("does not follow a pending link after the composer unmounts", async () => {
  const write = pendingWrite();
  const navigate = vi.fn();
  const view = render(<Page save={() => write.promise} navigate={navigate} />);
  fireEvent.click(screen.getByRole("link"));
  view.unmount();
  await act(async () => write.resolve());
  expect(navigate).not.toHaveBeenCalled();
});

it("leaves modified, cancelled, download, other-target and fragment links alone", () => {
  const save = vi.fn(async () => {});
  render(<Page save={save} navigate={vi.fn()} />);
  const link = screen.getByRole("link");
  for (const options of [
    { ctrlKey: true },
    { metaKey: true },
    { shiftKey: true },
    { altKey: true },
  ])
    fireEvent.click(link, options);
  link.setAttribute("download", "");
  fireEvent.click(link);
  link.removeAttribute("download");
  link.setAttribute("target", "_blank");
  fireEvent.click(link);
  link.removeAttribute("target");
  link.setAttribute("href", "#section");
  fireEvent.click(link);
  link.setAttribute("href", "mailto:help@example.com");
  fireEvent.click(link);
  expect(save).not.toHaveBeenCalled();
});

/** A link whose own handler navigates in the page, the way `next/link` does. */
function ClientLink({
  save,
  navigate,
  onError,
  go,
}: {
  save: () => Promise<void> | undefined;
  navigate: (href: string) => void;
  onError: () => void;
  go: () => void;
}) {
  useDraftNavigation(save, onError, navigate);
  return (
    <a
      href="/settings/archived"
      onClick={(event) => {
        event.preventDefault();
        go();
      }}
    >
      Archived sessions
    </a>
  );
}

it("starts the save for a link that navigates in the page, and does not hold it", async () => {
  const write = pendingWrite();
  const save = vi.fn(() => write.promise);
  const navigate = vi.fn();
  const go = vi.fn();
  render(<ClientLink save={save} navigate={navigate} onError={vi.fn()} go={go} />);
  fireEvent.click(screen.getByRole("link"));
  expect(save).toHaveBeenCalledOnce();
  expect(go).toHaveBeenCalledOnce();
  await act(async () => write.resolve());
  expect(navigate).not.toHaveBeenCalled();
  // Nothing is left held: the next click is not swallowed.
  fireEvent.click(screen.getByRole("link"));
  expect(go).toHaveBeenCalledTimes(2);
});

it("reports a failed save behind a link that left the page, after the page has gone", async () => {
  const write = pendingWrite();
  const onError = vi.fn();
  const view = render(
    <ClientLink
      save={() => write.promise.then(() => Promise.reject(new Error("Storage full")))}
      navigate={vi.fn()}
      onError={onError}
      go={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole("link"));
  // A link to another route unmounts the composer before its save settles.
  view.unmount();
  await act(async () => write.resolve());
  expect(onError).toHaveBeenCalledOnce();
});

it("reports a save that never settles instead of swallowing every later click", async () => {
  vi.useFakeTimers();
  try {
    const save = vi
      .fn()
      .mockReturnValueOnce(new Promise<void>(() => {}))
      .mockResolvedValue(undefined);
    const navigate = vi.fn();
    const onError = vi.fn();
    render(<Page save={save} navigate={navigate} onError={onError} />);
    fireEvent.click(screen.getByRole("link"));
    await act(async () => vi.advanceTimersByTime(SAVE_DEADLINE_MS));
    expect(onError).toHaveBeenCalledOnce();
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("link"));
    await act(async () => {});
    expect(navigate).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("ignores a save that settles after the deadline, and the next click still leaves", async () => {
  vi.useFakeTimers();
  try {
    const late = pendingWrite();
    const save = vi.fn().mockReturnValueOnce(late.promise).mockResolvedValue(undefined);
    const navigate = vi.fn();
    const onError = vi.fn();
    render(<Page save={save} navigate={navigate} onError={onError} />);
    fireEvent.click(screen.getByRole("link"));
    await act(async () => vi.advanceTimersByTime(SAVE_DEADLINE_MS));
    expect(onError).toHaveBeenCalledOnce();
    await act(async () => late.resolve());
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("link"));
    await act(async () => {});
    expect(navigate).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("lets the browser follow the link when the save says there is nothing to keep", () => {
  const navigate = vi.fn();
  const save = vi.fn(() => undefined);
  render(<Page save={save} navigate={navigate} />);
  expect(fireEvent.click(screen.getByRole("link"))).toBe(true);
  expect(save).toHaveBeenCalledOnce();
  expect(navigate).not.toHaveBeenCalled();
});
