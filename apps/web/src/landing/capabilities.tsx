import type { ReactNode } from "react";
import { PIXEL_ICONS, type PixelIcon, PixelSprite } from "./pixel-sprite.tsx";
import { Reveal } from "./reveal.tsx";
import { SectionHead } from "./section-head.tsx";

/**
 * What it does, as six capabilities with a line of proof each. Every one is a feature the product
 * has: a sandbox per task, the project's checks as the bar, "Test the app" with **Fix it**
 * (`docs/computer-use.md`), draft pull requests, follow-ups from review, and several tasks at
 * once on machines of their own. The Review chip names no command: the mockup's `/num1` is not
 * one the webhook answers to (`apps/api/src/github/webhook.ts` reads `/nap`), and a visitor who
 * copied it would get nothing.
 */
const CAPABILITIES: readonly {
  icon: PixelIcon;
  label: string;
  title: string;
  text: string;
  proof: ReactNode;
}[] = [
  {
    icon: "machine",
    label: "Sandbox",
    title: "It has its own computer",
    text: "Each project runs on an isolated cloud machine with files, a terminal and a browser, so it keeps going after you close the tab.",
    proof: (
      <>
        <span className="bl">■</span> own machine per project
      </>
    ),
  },
  {
    icon: "check",
    label: "Verify",
    title: "It checks its own work",
    text: "Your project's typecheck, tests and build decide when a change is done. A failure goes back into the loop for a fix.",
    proof: (
      <>
        <span className="ok">✓</span> typecheck · test · build
      </>
    ),
  },
  {
    icon: "look",
    label: "Test",
    title: "It tests the app like a user",
    text: "Ask it to test the app: it writes down what should happen, clicks through the running app, and marks each step. Fix it sends failures back.",
    proof: (
      <>
        <span className="ok">✓</span> 3 passed <span className="bad">✗</span> 1 failed
      </>
    ),
  },
  {
    icon: "repo",
    label: "Repo",
    title: "Hand it your repo",
    text: "Connect GitHub and give it a task. Publish the verified result as a draft pull request against the branch you chose.",
    proof: (
      <>
        <span className="bl">◆</span> PR #214 · draft · verified
      </>
    ),
  },
  {
    icon: "talk",
    label: "Review",
    title: "Review it like a teammate's",
    text: "Ask for a change with a command in a pull request comment, then approve it. The follow-up works on the same branch.",
    proof: (
      <>
        <span className="bl">↻</span> follow-up on the same branch
      </>
    ),
  },
  {
    icon: "many",
    label: "Parallel",
    title: "Hand it the backlog",
    text: "Work on several projects at once. Each has its own machine, so they don't step on each other.",
    proof: (
      <>
        <span className="bl">▸</span> 2 running · 1 ready
      </>
    ),
  },
];

export function Capabilities() {
  return (
    <section id="product" aria-labelledby="product-title" className="n1-sec n1-sec-tight n1-wrap">
      <SectionHead
        id="product-title"
        index="02"
        label="What it does"
        title={
          <>
            Everything a<br />
            developer does.
          </>
        }
      >
        <p>
          Give it an idea or a repo, then close the tab. It keeps working on a machine of its own,
          and you come back to work you can check.
        </p>
      </SectionHead>
      <Reveal className="n1-caps">
        {CAPABILITIES.map((capability) => (
          <article key={capability.label} className="n1-cap">
            <div className="n1-cap-top">
              <PixelSprite rows={PIXEL_ICONS[capability.icon]} colors={{ X: "#121110" }} unit={4} />
              <span className="n1-label">{capability.label}</span>
            </div>
            <h3>{capability.title}</h3>
            <p>{capability.text}</p>
            <div className="n1-proof">{capability.proof}</div>
          </article>
        ))}
      </Reveal>
    </section>
  );
}
