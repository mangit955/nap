# T3 Code's borders and skeleton

Captured with `verify-nap` (fake model and sandbox, Chrome at 1440×900) at `af193920`. The rims
were then mixed from white instead of the slightly grey ink, about 10% brighter, and dialogs gained
T3's top line; the layout and the skeleton are unchanged since.

- [`01-add-menu-icons.png`](01-add-menu-icons.png): the composer's add menu, with lucide's
  image-plus for Upload media (disabled: the fake model takes no media) and folder-git for
  Repositories, in place of the `▧` and `@` glyphs. The menu wears the 10% hairline.
- [`02-workspace-borders.png`](02-workspace-borders.png): a project with the thread details card
  open. The card, the changed-files card and the app-test offer take the 8% card border, and the
  composer takes its 5% outline. None of them has the old catch-light along the top.
- [`03-skeleton.png`](03-skeleton.png): the transcript's placeholder, held on screen by adding
  1.5 s of network latency through Chrome DevTools. Its box measured x 380–1116, the 736px
  conversation lane; the details card, once drawn, sits at x 1148–1428, so the two cannot overlap.

The values come from the stylesheet shipped inside T3 Code's desktop app: `dropdown-glass` border
`--contrast-foreground` at 10%, the composer outline white at 5% with a 3% highlight, `--border`
`#ffffff14`, `dialog-glass` that border with `inset 0 1px #ffffff0a`, and the skeleton
`bg-muted-foreground/15` with a 2.4s `steps(4, end)` pulse to 55%.
