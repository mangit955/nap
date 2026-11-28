import { FEATURED_REPLAY_PATH } from "../replay/featured.ts";
import { Reveal } from "./reveal.tsx";
import { SectionHead } from "./section-head.tsx";
import { ProductWindow } from "./showcase/product-window.tsx";

/**
 * A session, drawn as the product shows it once the work is done. The picture is a stand-in
 * (`showcase/product-window.tsx`); the link opens a different, real recording, so it is offered as
 * "a recorded session" rather than as the replay of the one drawn here.
 */
export function SessionShowcase() {
  return (
    <section id="session" aria-labelledby="session-title" className="n1-sec n1-wrap">
      <SectionHead
        id="session-title"
        index="03"
        label="A whole session"
        title={
          <>
            One prompt.
            <br />A working app.
          </>
        }
      >
        <p>
          A schema, an API, a dashboard, and every check passed.{" "}
          <a href={FEATURED_REPLAY_PATH}>Watch a recorded session</a> to see the agent work step by
          step.
        </p>
      </SectionHead>
      <Reveal className="n1-frame">
        <ProductWindow />
      </Reveal>
    </section>
  );
}
