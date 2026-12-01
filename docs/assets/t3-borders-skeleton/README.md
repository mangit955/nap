# T3 Code's borders and skeleton

Captured with `verify-nap` (fake model and sandbox, Chrome at 1440×900) at `988450fe`, with the
final rims: each glass surface has a single T3 hairline and no ring from its shadow.

- [`01-add-menu-icons.png`](01-add-menu-icons.png): the composer's add menu, with lucide's
  image-plus for Upload media (disabled: the fake model takes no media) and folder-git for
  Repositories, in place of the `▧` and `@` glyphs. The menu wears the 10% hairline.
- [`02-workspace-borders.png`](02-workspace-borders.png): a project with the thread details card
  open. The card, the changed-files card and the app-test offer take the 8% card border, and the
  composer takes its 5% outline. None of them has the old catch-light along the top.
- [`03-skeleton.png`](03-skeleton.png): the transcript's placeholder, held on screen by adding
  1.5 s of network latency through Chrome DevTools. Its box measured x 380–1116, the 736px
  conversation lane; the details card, once drawn, sits at x 1148–1428, so the two cannot overlap.
- [`04-chat-sidebar-black.png`](04-chat-sidebar-black.png): taken at `22a0e621`. The conversation
  on the sidebar's black: sampled, the sidebar, the header and the chat area are all `(0,0,0)`,
  where the chat area was `(10,10,10)`. The details card keeps its own glass, unchanged.

The values come from the stylesheet shipped inside T3 Code's desktop app: `dropdown-glass` border
`--contrast-foreground` at 10%, the composer outline white at 5% with a 3% highlight, `--border`
`#ffffff14`, `dialog-glass` that border with `inset 0 1px #ffffff0a`, and the skeleton
`bg-muted-foreground/15` with a 2.4s `steps(4, end)` pulse to 55%.
