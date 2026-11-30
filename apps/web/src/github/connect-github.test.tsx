import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { ConnectGitHub } from "./connect-github.tsx";

it("asks a guest to sign in before connecting repositories", () => {
  render(<ConnectGitHub />);
  expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute(
    "href",
    "/sign-in?upgrade=1",
  );
  expect(screen.getByRole("heading", { level: 1, name: "Connect GitHub" })).toBeVisible();
  expect(screen.getByRole("link", { name: "Back to workspace" })).toHaveAttribute(
    "href",
    "/dashboard",
  );
  expect(screen.getByText(/guest projects stay behind with the guest session/i)).toBeVisible();
});
