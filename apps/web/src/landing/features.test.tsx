import { render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComputerArt } from "./computer-art.tsx";
import { ChecksArt } from "./feature-art.tsx";
import { Features } from "./features.tsx";

afterEach(() => vi.unstubAllGlobals());

describe("what nap does", () => {
  it("gives each row one heading and a link onward", () => {
    render(<Features />);
    const rows = screen.getAllByRole("article");
    expect(rows.map((row) => within(row).getByRole("heading", { level: 2 }).textContent)).toEqual([
      "Hand it your repo. Come back to a pull request. Connect GitHub and give nap a task.",
      "It checks its own work. Your project's tests, typecheck and build decide when a change is done.",
      "It tries the app the way you would. Nap opens what it built in a browser on its own desktop, and looks.",
      "Review it like a teammate's work. Review the pull request on GitHub the way you always do.",
    ]);
    expect(rows.map((row) => within(row).getByRole("link").getAttribute("href"))).toEqual([
      "/sign-up",
      "/docs/verification",
      "/docs/verification",
      "/sign-up",
    ]);
  });

  it("sets each heading's claim apart from its title, and numbers the rows for the eye only", () => {
    render(<Features />);
    const rows = screen.getAllByRole("article");
    expect(rows.map((row) => row.querySelector("h2 > span")?.textContent)).toEqual([
      "Connect GitHub and give nap a task.",
      "Your project's tests, typecheck and build decide when a change is done.",
      "Nap opens what it built in a browser on its own desktop, and looks.",
      "Review the pull request on GitHub the way you always do.",
    ]);
    const numbers = rows.map((row) => row.querySelector(".lp-row-index"));
    expect(numbers.map((number) => number?.textContent)).toEqual(["01", "02", "03", "04"]);
    for (const number of numbers) expect(number).toHaveAttribute("aria-hidden", "true");
  });

  it("never repeats the claim in the paragraph under it", () => {
    render(<Features />);
    for (const row of screen.getAllByRole("article")) {
      const claim = row.querySelector("h2 > span")?.textContent ?? "";
      expect(claim).not.toBe("");
      expect(row.querySelector("p")?.textContent).not.toContain(claim);
    }
  });

  it("names each row's picture and offers nothing inside it to click", () => {
    render(<Features />);
    for (const row of screen.getAllByRole("article")) {
      const picture = within(row).getByRole("img");
      expect(picture).toHaveAccessibleName();
      expect(within(picture).queryAllByRole("button")).toHaveLength(0);
      expect(within(picture).queryAllByRole("link")).toHaveLength(0);
    }
  });

  it("shows the pull request from the sample data, and asks nothing of the network", async () => {
    const network = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", network);
    render(<Features />);
    const [repo, , , review] = screen.getAllByRole("article");
    if (repo === undefined || review === undefined) throw new Error("rows are missing");
    await waitFor(() =>
      expect(repo.querySelector(".lp-pane-pr")).toHaveTextContent(
        "Email customers when a payment fails",
      ),
    );
    await waitFor(() => expect(review).toHaveTextContent(/link straight to the billing page/));
    expect(network).not.toHaveBeenCalled();
  });

  it("draws no raw timestamps, copy buttons or avatars in the pictures", async () => {
    render(<Features />);
    await waitFor(() =>
      expect(document.body).toHaveTextContent(/link straight to the billing page/),
    );
    expect(document.querySelector(".lp-review-pr time")).toBeNull();
    expect(document.querySelector("[aria-label='Copy response']")).toBeNull();
    expect(document.querySelector("img[src*='github.com']")).toBeNull();
  });

  it("opens the failed test with its output showing", () => {
    render(<Features />);
    expect(document.body).toHaveTextContent("expected 1 email, received 4");
  });

  it("types nothing out: no message in a picture is drawn as still arriving", () => {
    // The transcript fades in the words of a message it thinks is still streaming, which on a
    // still picture reads as letter-by-letter typing. A finished turn ends the sample data.
    render(<Features />);
    expect(document.querySelector("[data-streaming]")).toBeNull();
  });
});

describe("the checks row's story", () => {
  const text = () => document.body.textContent ?? "";

  it("shows the test failing first, with nothing after it", () => {
    render(<ChecksArt shown={1} />);
    expect(text()).toContain("expected 1 email, received 4");
    expect(text()).not.toContain("every Stripe retry sends another email");
    expect(text()).not.toContain("212 tests passed");
    expect(document.querySelector(".lp-window-header")).toHaveTextContent("Working");
  });

  it("then the agent says why and changes the code, before anything passes", () => {
    render(<ChecksArt shown={2} />);
    expect(text()).toContain("every Stripe retry sends another email");
    expect(text()).not.toContain("212 tests passed");
  });

  it("ends with the checks passing and the job verified", () => {
    render(<ChecksArt shown={3} />);
    expect(text()).toContain("Typecheck, all 212 tests and the production build pass.");
    expect(document.querySelector(".lp-window-header")).toHaveTextContent("Verified");
  });

  it("is the finished story when nothing says how far it has played", () => {
    render(<ChecksArt />);
    expect(text()).toContain("Typecheck, all 212 tests and the production build pass.");
  });
});

describe("the computer row's story", () => {
  const card = () => screen.getByRole("region", { name: "App test results", hidden: true });

  it("tests the example booking app on the agent's own desktop, under its pointer", () => {
    render(<ComputerArt />);
    const desktop = document.querySelector(".lp-computer-desktop");
    expect(desktop).toHaveTextContent("Computer");
    expect(desktop?.querySelector(".lp-booking-app")).not.toBeNull();
    expect(desktop?.querySelector(".lp-computer-pointer")).not.toBeNull();
  });

  it("makes one assertion per beat, still running until the last", () => {
    render(<ComputerArt shown={1} />);
    expect(card()).toHaveTextContent("Testing the app…");
    expect(card()).toHaveTextContent("1 passed");
    expect(within(card()).queryByRole("button", { name: "Fix it", hidden: true })).toBeNull();
    expect(document.querySelector(".lp-computer")).toHaveAttribute("data-assertion", "1");
  });

  it("ends with two assertions passed, one failed, and Fix it offered as the product offers it", () => {
    render(<ComputerArt />);
    expect(card()).toHaveTextContent("Test results");
    expect(card()).toHaveTextContent("2 passed");
    expect(card()).toHaveTextContent("1 failed");
    expect(card()).toHaveTextContent("The arrow keys move between arrival dates");
    // Enabled, so it is drawn in the accent rather than greyed out; the picture is inert.
    expect(within(card()).getByRole("button", { name: "Fix it", hidden: true })).toBeEnabled();
  });
});
