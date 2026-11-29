import type { ComputerAnnotation } from "@nap/shared/computer";
import { Check, Minus, X } from "lucide-react";

type Result = Extract<ComputerAnnotation, { type: "assertion" }>["result"];

/**
 * A test's three counts in the changed-files card's colour rule: the first count `ink-2`, the
 * rest `muted`, and failures `danger` only when there are some. Returned bare, so each caller sets
 * its own gap and size on the element around them.
 */
export function TestCounts({
  counts,
}: {
  counts: { passed: number; failed: number; untested: number };
}) {
  return (
    <>
      <span className="text-ink-2">{counts.passed} passed</span>
      <span className={counts.failed > 0 ? "text-danger" : "text-muted"}>
        {counts.failed} failed
      </span>
      <span className="text-muted">{counts.untested} untested</span>
    </>
  );
}

const MARK: Record<Result, { label: string; Icon: typeof Check; tone: string }> = {
  // Success stays unmarked in colour: a muted tick, so a failure is the only thing that shouts.
  passed: { label: "Passed", Icon: Check, tone: "text-muted" },
  failed: { label: "Failed", Icon: X, tone: "text-danger" },
  untested: { label: "Untested", Icon: Minus, tone: "text-muted" },
};

/** An assertion's verdict as an icon. Its name carries the verdict to a screen reader. */
export function AssertionMark({ result, className }: { result: Result; className: string }) {
  const { label, Icon, tone } = MARK[result];
  return <Icon role="img" aria-label={label} className={`${className} ${tone}`} />;
}

/** Minutes and seconds, as a player shows them: 0:48, 12:05. */
export function clock(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}
