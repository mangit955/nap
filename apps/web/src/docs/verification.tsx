/**
 * What the system finds, as against what the model claims.
 *
 * The three-valued check and the three-valued verdict are the substance of this section, and both
 * are here because the middle value in each is the one that took work: *absent* is not failure,
 * and *errored* is not the project's fault.
 */

import { REPO_URL } from "../landing/github-button.tsx";
import { Code, Facts, Figure, Lede, P, Source, Sub, Term } from "./prose.tsx";

const LOOP = `turn.completed          the model's claim
      │
      ├── changed no files ──────────────► job closes: unverified
      │
      ▼
commit                  every completed turn commits
      │
      ▼
run the project's checks, cheapest first, stopping at the first failure
      │
      ├── passed  ──► imported repository: a reviewer checks the work (below)
      │                 └── proved a problem ──► a repair turn opens, carrying it
      │               the commit becomes a checkpoint, job closes: verified
      ├── failed  ──► a repair turn opens, carrying the failure
      └── errored ──► nothing was learned; job closes: abandoned`;

export function Verification() {
  "use no memo"; // `outline.ts` calls this as a plain function; see why there.
  return (
    <>
      <Lede>
        <Code>turn.completed</Code> is the model&rsquo;s claim that the work is done, not the
        system&rsquo;s finding that it is. Verification is what turns one into the other.
      </Lede>

      <Figure label="What happens after the model says it has finished.">{LOOP}</Figure>

      <Sub>A check has three outcomes, and the third is load-bearing</Sub>

      <P>
        A <Term>check</Term> is one command, run in the sandbox, that passed, failed, or was{" "}
        <Term>absent</Term>. Absent is not failure, and the gap matters in both directions: a
        project with no test script has not failed its tests, and treating a missing script as a
        failure would put every fresh project into a repair loop it cannot leave.
      </P>

      <P>
        Which checks exist is <em>discovered from the project</em> rather than declared by the model
        — read out of its manifest, so an agent cannot pass by claiming a check it never had. They
        run cheapest first and stop at the first failure, because the second failure teaches nothing
        the first has not already earned a repair turn for.
      </P>

      <Sub>A verdict has three outcomes too, and they are not the same three</Sub>

      <Facts
        items={[
          {
            term: "Passed",
            body: "The run is sound. The commit becomes a checkpoint.",
          },
          {
            term: "Failed",
            body: "The project's own problem, and the thing a repair turn is for.",
          },
          {
            term: "Errored",
            body: (
              <>
                Nothing was learned about the project — the sandbox refused the command, a check ran
                past its five minutes or was cancelled, or the preview listens inside and is
                unreachable from outside. A repair turn on that would ask a model to fix a machine
                it cannot see, so <Term>an errored run is never written as a verification</Term> and
                the job ends abandoned instead.
              </>
            ),
          },
        ]}
      />

      <Sub>Repair is a turn, not a smaller thing</Sub>

      <P>
        A failed verification opens a repair turn, and it is an ordinary turn whose prompt happens
        to come from the failure rather than from you. That is what makes it inherit budgets,
        cancellation, event ordering and commit-on-completion without any of them being rebuilt. The
        bound is attempts rather than a token ledger: three, after which the job closes{" "}
        <Term>exhausted</Term> with the last good checkpoint still intact.
      </P>

      <P>
        Each repair carries a <Term>job brief</Term> — the objective, and every verification failure
        already seen on this job, oldest first. That second half is procedural memory done
        deterministically, and it exists because a transcript shows the model confidently finishing
        and never that the finish was rejected. Without it, each repair is free to make the last
        one&rsquo;s mistake again. It is near-unevictable from the context window on purpose: the
        situation it exists for is a long repair with a full window, which is exactly when the turn
        that stated the objective has fallen out of it.
      </P>

      <Sub>An imported repository&rsquo;s job is also reviewed</Sub>

      <P>
        A project&rsquo;s checks catch what its scripts catch. Work that builds, passes an unrelated
        suite and does not do what was asked passes them. So when an imported GitHub
        repository&rsquo;s checks pass, and before the job becomes a pull request, a{" "}
        <Term>reviewer</Term> looks: a second model with a fresh conversation, given the request and
        the files the agent changed, that can read files and run commands and has no tool that
        writes. Anything a command of its leaves behind is reset to the checked commit.
      </P>

      <P>
        Only a problem it <em>proved</em> sends the agent back: it must name a command it ran in
        that review and quote what the command printed, and Nap checks both against its own record
        before believing it. A command that only shows a file or prints its own words proves
        nothing. Anything else it says is a note. When the review that passed the published commit
        left notes, the draft pull request&rsquo;s description shows them in a code block, with
        common credential shapes redacted on a best effort. On a public repository it shows only
        each finding&rsquo;s summary, in the reviewer&rsquo;s own words, and leaves out the commands
        it recorded, what they printed and any error it met, since a secret in those need not look
        like one. A review has ten model calls to read and run things; commands asked for in the
        tenth are not run, and an eleventh asks for its report. A review that still does not finish,
        on a model error or a report Nap cannot read, is tried once more on the same commit, and one
        that fails twice blocks nothing. A job is reviewed at most twice, and only while two repairs
        are left: one for the review, and one should that repair break a check. If both of those
        leave a check red, the job ends out of repairs without a pull request. The review runs on
        the turn&rsquo;s model and account, so whoever pays for the turn pays for its review, and
        once it returns, the tokens it spent are recorded in the session&rsquo;s log beside the
        turn&rsquo;s.
      </P>

      <Sub>What a long job costs, and the ceiling that actually fires</Sub>

      <P>
        Four turns on one project is where that stops being theoretical. Two ceilings exist and they
        are not the same ceiling: one caps a <em>single request</em>, the other caps the{" "}
        <em>sum over a turn&rsquo;s round trips</em> — and a turn re-sends its whole transcript on
        every round trip, so its bill is roughly the assembled size <em>times</em> its step count.
        Both factors grow with the session. A real funded session died on the second ceiling while
        sitting at a fifth of the first, which means the truncation ladder was perfectly correct and
        had never run.
      </P>

      <P>
        So tool traffic from every finished turn is emptied <Term>unconditionally</Term>, before the
        budget is consulted. The call keeps its shape — which tool, against which path — so the turn
        still reads as something that happened; what goes is any argument big enough to be a
        file&rsquo;s contents, and everything the call printed. This cheap pruning preserves prose
        on both sides, and any question the agent put to the person, whose answer may be no more
        than the option picked. Fitting was never the only test; being worth repeatedly sending
        matters too.
      </P>

      <P>
        Long tasks also compact their working conversation between completed tool batches, before
        the next model call. The agent considers estimated or reported context and room for the next
        response; how much of the task&rsquo;s budget is left is not a reason to compact. The
        summary costs tokens from that same budget; compaction never resets what the task has
        already spent.
      </P>
      <P>
        You can request this with <Code>/compact</Code> or the Context control above the composer. A
        status line shows progress, completion or failure, with the context size before and after
        when both are known. A message submitted during compaction waits for it to finish. Stop
        cancels the work. Your original transcript remains available, and the saved summary records
        exactly where later conversation resumes after a worker restart.
      </P>
      <P>
        Original user requests and the current job brief survive separately from the summary.
        Summaries and quoted tool output remain conversation data, outside trusted application
        instructions. If compaction fails, the previous working context stays usable. If essential
        instructions still exceed the budget, the turn stops instead of silently shortening them.
      </P>
      <P>
        The conversation a summary replaces stays within the agent&rsquo;s reach. Each compaction
        writes its messages, tool calls and tool results to a plain-text file in the project&rsquo;s
        sandbox, outside the project folder, so it is never committed or served. Every entry is
        numbered by its place in the session&rsquo;s event log. The summary cites those numbers, and
        the agent is told where the file is so it can search for a detail the summary left out
        instead of redoing the work. The file is rebuilt from the log whenever a sandbox does not
        have it, such as after a project is reopened.
      </P>

      <P>
        The failing session&rsquo;s event log is committed to the repository unedited, so the
        measurement behind that reproduces for nothing rather than being a number in a paragraph.
      </P>

      <P>
        The deterministic loop runs sandbox commands and a preview probe. Agent computer use is a
        separate capability behind a desktop port. Its assertions do not advance the verification
        checkpoint. App test turns have separate ceilings of 30 model steps and 160,000 tokens. They
        can read source and use the computer; they cannot edit source or run commands. Failed
        assertions wait for an explicit repair request. The test after a repair is judged against
        what was first asked for, never against the repair&rsquo;s own instructions.
      </P>

      <P>
        <Source
          href={`${REPO_URL}/blob/main/docs/adr/0006-a-completed-turn-is-a-claim-not-a-fact.md`}
        >
          ADR-0006
        </Source>
        {" · "}
        <Source
          href={`${REPO_URL}/blob/main/docs/adr/0007-the-check-primitive-moves-below-both.md`}
        >
          ADR-0007 — The check primitive moves below both the runtime and the benchmark
        </Source>
        {" · "}
        <Source
          href={`${REPO_URL}/blob/main/docs/adr/0011-an-old-turns-tool-traffic-is-not-worth-carrying.md`}
        >
          ADR-0011 — An old turn&rsquo;s tool traffic is not worth carrying
        </Source>
      </P>
    </>
  );
}
