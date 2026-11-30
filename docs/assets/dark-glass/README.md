# Dark glass

The dashboard and workspace after the dark-glass pass: a black canvas, darker raised surfaces,
one glass recipe on every glass surface, corners one notch sharper, a transcript-style test results
card, a redesigned recording player, two-letter source marks, and a model picker that closes with
one fade.

The workspace's transcript and right panel stay `#0a0a0a`, as in the approved mockup: they are
hard-coded in `right-panel.css` rather than drawn from `--color-surface`, so there is a one-step
change under the black header. Taking them to black is a separate decision.

## Before

The `*-before.png` images are the live app on `main`, captured for the design review at 1440×813:
[dashboard](dashboard-before.png), [workspace](workspace-before.png),
[composer over the transcript](composer-before.png), [model picker](model-picker-before.png),
[test results card](test-card-before.png) and [sidebar](sidebar-before.png). No before image of
the recording player is included.

## After

Captured with `verify-nap` (real web app, API, worker and Postgres; scripted model, in-memory
sandbox) at 1440×813 on 2026-11-29:

- [dashboard](dashboard-after.png), [workspace](workspace-after.png) after two follow-up turns,
  [composer over the transcript](composer-after.png) with the transcript scrolled under it and the
  "Scroll to end" pill, and the [model picker](model-picker-after.png) opened from the composer.
- [test results cards](test-cards-after.png), [recording player](recording-player-after.png) and
  [source marks](source-marks-after.png), plus the [cards](test-cards-phone-after.png) and
  [player](recording-player-phone-after.png) at 390px.

The fake model is not image-capable, so a real app test cannot run on the fixture. The cards, the
player and the source marks were rendered on a temporary route, removed before commit, that
mounted the real `AppTestResult`, `RecordingViewer` and `SourceMark` inside the dashboard's token
scope, with a 48-second WebM made from a recording frame as the video. The thumbnail on each card
is that video's own first frame, drawn by the browser. The fixture's sessions all come from
Scratch, which keeps the Nap mark, so repository marks are shown on that route too.

The [settings page's API-key dialog](settings-key-dialog-after.png) opens with no `.dashboard-frame`
above it. Its computed style there: background `--color-panel` at 72%, backdrop filter
`blur(40px) saturate(2) brightness(0.55)`, and the rim (since replaced by T3 Code's hairlines, see
[`../t3-borders-skeleton/`](../t3-borders-skeleton/README.md)), because the glass tokens are declared
at the root as well as in each palette scope.

## The picker's close

Sampled over CDP every animation frame after Escape, with the popup's computed opacity:

- With `.nap-float[data-closed]`: 1.00, 0.97, 0.82, 0.54, 0.31, 0.16, 0.08, 0.03, 0.01, 0.00,
  then unmounted at 185ms. One fade.
- With that rule removed from the fixture's copy: 0.00, then the arrival keyframes
  (`float-in`) from 0.03 up to 1.00 over 170ms, then unmounted. The double flash.
