/**
 * The job: one objective, folded out of the log, surviving the turn it started in.
 *
 * The number that matters here is the repair bound, and it is stated once, in this section, as
 * `MAX_REPAIR_ATTEMPTS` reads it. The README says a job is bounded; how many attempts that comes
 * to is a mechanism, and mechanisms live here.
 */

import { REPO_URL } from "../landing/github-button.tsx";
import { Code, Facts, Figure, Lede, P, Source, Sub, Term } from "./prose.tsx";

const PHASES = `open        working ──► verifying ──► repairing ──┐
                  ▲                            │
                  └────────────────────────────┘   up to 3 attempts

closed      verified     checks passed — the commit is a checkpoint
            unverified   the turn changed no files, so there was nothing to check
            exhausted    3 repairs spent, checks still red
            abandoned    the turn was cancelled or refused, or its checks learned nothing
            superseded   left open by a restart, then replaced by a message`;

export function DurableJobs() {
  "use no memo"; // `outline.ts` calls this as a plain function; see why there.
  return (
    <>
      <Lede>
        A <Term>job</Term> is one objective and the durable unit of work that outlives a turn: what
        was asked, what phase it is in, what has been verified, and how many repair attempts remain.
      </Lede>

      <P>
        It has no table and no file behind it. A job is a fold over the session&rsquo;s events,
        exactly as a turn is — so there is one source of truth rather than two that can disagree,
        and resuming is replaying. Every turn belongs to one. A job opens on a prompt and stays open
        until verification agrees it is satisfied or its attempts run out, which is why a trivial
        request and a six-turn build need no decision in advance about which they are.
      </P>

      <Figure label="Three phases while open, five ways to close.">{PHASES}</Figure>

      <P>
        <Term>Unverified</Term> is the one worth pausing on: a turn that changed no files has not
        failed its checks, because there was nothing to check. Calling that a failure would put
        every conversational turn into a repair loop it cannot leave. It is not a success either,
        and it gets its own word rather than being folded into one of the neighbours.
      </P>

      <Sub>Continuing, which is not resuming</Sub>

      <P>
        A process restart leaves a job <em>open</em> rather than failing it. When somebody next
        presses Resume on the project, the open job is continued — and nothing continues a job while
        nobody is watching, which is deliberate: an unattended sandbox is a sandbox being paid for.
        Opening the project alone starts nothing.
      </P>

      <P>
        A message sent instead of Resume closes the interrupted job before its own job opens. A plan
        proposal opens no job, so it leaves the interrupted one for Resume. If the log already holds
        the answer, the job closes as that answer. Otherwise it closes as <Term>superseded</Term>,
        and a notice in the chat says so: whatever it saved is left unchecked, and the checks after
        your next change run across the whole project and cover it. Superseding spends nothing,
        where continuing first could spend repair turns on an objective the message has moved on
        from.
      </P>

      <P>
        Either way, a job whose worker had already passed its checks and saved the commit as a
        checkpoint is closed as verified, without running the checks again. In a GitHub project it
        then goes on to publishing as any verified job does: marked ready to publish, and published
        straight away when auto-publish is on. What it publishes is that checkpoint, never a commit
        made after it.
      </P>

      <P>
        That is a different word from <Term>resume</Term>, which already means bringing a put-away
        project&rsquo;s sandbox back up. The two are separate operations on separate things, and the
        glossary keeps them apart on purpose.
      </P>

      <Sub>What you actually see of it</Sub>

      <P>
        The workspace bar names the current job&rsquo;s phase — Working, Verifying, Repairing,
        Verified, Out of repairs — and it sits outside the chat, so collapsing the chat to give the
        preview the whole window does not take the one signal saying whether the project works off
        the screen with it. When the project&rsquo;s checks fail and the job continues, the
        transcript shows the turn that follows under &ldquo;Verification asked for a repair&rdquo;,
        so a reader can tell that the project&rsquo;s own checks prompted it rather than the person
        who asked.
      </P>

      <Facts
        items={[
          {
            term: "One function decides all of it",
            body: (
              <>
                <Code>foldJobs</Code> in <Code>@nap/shared</Code> — pure, over the event list, with
                no I/O and nothing to mock.
              </>
            ),
          },
          {
            term: "A job is not a benchmark task",
            body: "A benchmark's task, such as one of Terminal-Bench's, is a specification of work to be repeated; a job is one actual piece of work being done once. The words collide and both keep their names.",
          },
        ]}
      />

      <P>
        <Source
          href={`${REPO_URL}/blob/main/docs/adr/0006-a-completed-turn-is-a-claim-not-a-fact.md`}
        >
          ADR-0006 — A completed turn is a claim, not a fact
        </Source>
      </P>
    </>
  );
}
