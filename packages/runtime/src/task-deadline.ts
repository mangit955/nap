/**
 * What a benchmark task's agent is reminded of as its time runs down.
 *
 * The prompt states the time limit once, at the start (`renderTaskTimeLimit`), and a model deep in
 * a long search does not look back at it: two dev trials ran to their limit with the task's answer
 * file never written, one of them after half an hour of OCR passes over a video, and a third
 * worked until two seconds before the machine was stopped, leaving no time for the review its
 * claim was owed. So the turn is told twice, at fixed points of the task's own limit: once early,
 * to put a best answer in place and improve it from there, and once near the end, to make sure it
 * is in place and finish with time to spare, which is what a review of the claim needs. Like the
 * prompt, neither says to check the work (`docs/gotchas/model.md`). Each reminder is recorded as a
 * `system.notice`, so a trajectory shows when it was given. Nothing here reads the task: every task
 * with a time limit gets the same two reminders at the same points of it.
 *
 * A reminder is given once, into the conversation of the round it fell in. A fix round the review
 * sent back, or a conversation rebuilt by a compaction, does not carry it again; the system
 * prompt's time-limit line, which says when the task ends, is what every request keeps.
 */

/** When the first reminder comes: a third of the way through the task's time. */
export const DRAFT_REMINDER_AT = 1 / 3;

/**
 * How long before the end the second reminder comes: a fifth of the task's time, never more than
 * five minutes, and never less than a minute more than the review's own stop before the end. On a
 * fifteen-minute task that is three minutes, enough for a claim made then to be reviewed before the
 * review stops (`REVIEW_STOPS_BEFORE_DEADLINE_MS`). On a five-minute task a fifth would land on the
 * review's stop itself, so the floor moves it earlier. It never comes before the first reminder.
 */
export const WRAP_UP_SHARE = 1 / 5;
export const WRAP_UP_MAX_MS = 5 * 60_000;
export const WRAP_UP_BEFORE_REVIEW_STOP_MS = 60_000;

type Checkpoint = { at: number; text: string };

export type TaskDeadlineOptions = {
  startedAt: number;
  endsAt: number;
  /** How long before the end a review stops, which the second reminder comes a minute before. */
  reviewStopsBeforeMs: number;
  clock: () => number;
  /** Called with each reminder as it is given, for the trajectory. */
  notify: (text: string) => void;
};

/**
 * The two reminders, given before the first model request after each point is passed. Shaped as
 * the agent's turn hook (`beforeModel`), so the composition hands it to the agent as one; one
 * instance serves every round of the task, so a reminder is given once however many rounds follow.
 */
export class TaskDeadline {
  readonly #options: TaskDeadlineOptions;
  readonly #pending: Checkpoint[];

  constructor(options: TaskDeadlineOptions) {
    this.#options = options;
    const { startedAt, endsAt } = options;
    const total = endsAt - startedAt;
    const ends = new Date(endsAt).toISOString().slice(11, 19);
    const draftAt = startedAt + total * DRAFT_REMINDER_AT;
    const wrapUp = Math.max(
      Math.min(WRAP_UP_MAX_MS, total * WRAP_UP_SHARE),
      options.reviewStopsBeforeMs + WRAP_UP_BEFORE_REVIEW_STOP_MS,
    );
    const wrapUpAt = Math.max(draftAt, endsAt - wrapUp);
    const minutes = Math.max(1, Math.round((endsAt - wrapUpAt) / 60_000));
    this.#pending = [
      {
        at: draftAt,
        text: `A third of this task's time has gone; it ends at ${ends} UTC. If what the task asks for is not in place yet, put your best answer there now, even an incomplete one, and improve it from there. When time runs out, what is in place is what gets judged, and nothing in place scores nothing.`,
      },
      {
        at: wrapUpAt,
        text: `About ${minutes} minute${minutes === 1 ? "" : "s"} of this task's time ${minutes === 1 ? "is" : "are"} left; it ends at ${ends} UTC. Make sure your best answer is in place now, start nothing long, and finish with a few minutes to spare.`,
      },
    ];
  }

  /**
   * The reminder for the latest point passed since the last request, or nothing. When a request
   * comes after both points, only the later is given: it says everything the earlier would.
   */
  beforeModel(): string | undefined {
    const now = this.#options.clock();
    const passed = this.#pending.filter((checkpoint) => checkpoint.at <= now);
    if (passed.length === 0) return undefined;
    this.#pending.splice(0, passed.length);
    const latest = passed.at(-1);
    if (latest === undefined) return undefined;
    this.#options.notify(latest.text);
    return latest.text;
  }
}
