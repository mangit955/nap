/**
 * A browser check that the app's frame survives navigation, on a running verify-nap fixture.
 *
 * Every unit test mocks `usePathname` and stubs `history.pushState`, so two promises the web app
 * rests on are only visible in a real browser:
 *
 * - The sidebar is drawn once, by the `(app)` layout, and moving between the dashboard and a
 *   project — or between projects — changes only the page beside it: the same sidebar nodes stay
 *   mounted, the frame shows no loading state, and the session list is not read again.
 * - A sidebar switch inside the workspace is a `history.pushState`, which Next 16 folds into its
 *   router: `usePathname` follows it, and so do back and forward. A Next upgrade that stopped
 *   doing so would leave the URL moving and the page standing still, with every suite green.
 *
 * Run again whenever `next` is bumped, and after any change to the `(app)` layout or the sidebar.
 * Every broken promise is reported, not only the first, so the same walk measures a base build.
 *
 * Run: bun run verify-nap:frame-check [--run=<run directory>]   (after `verify-nap signin`)
 */
import { chromium, type Page, type Request } from "playwright-core";
import { findRunDirectory, hydrated, readRun } from "./fixture-run.ts";

const PROJECT_ROW = '.dashboard-sidebar a[href^="/p/"]';
const COMPOSER = "Describe the app you want";

/** What a full document load would wipe, and what a sidebar drawn again would not carry. */
const MARK = `frame-check-${Date.now()}`;

/**
 * A read of the list this soon after a write is the list changing — opening an unread session
 * marks it seen, and the sidebar reads the answer back — not the move.
 */
const WRITE_WINDOW_MS = 3_000;

type Loading = { label: string; at: string };
type FrameState = {
  __frameCheck?: string;
  __frameLoads?: Loading[];
  __frameObserver?: MutationObserver;
};

const broken: string[] = [];

function fail(message: string): never {
  throw new Error(message);
}

function report(problem: string) {
  console.log(`BROKEN: ${problem}`);
  broken.push(problem);
}

async function projectIds(page: Page): Promise<string[]> {
  return page.$$eval(PROJECT_ROW, (links) =>
    links.map((link) => decodeURIComponent(link.getAttribute("href")?.slice(3) ?? "")),
  );
}

const rowFor = (projectId: string) => `${PROJECT_ROW}[href="/p/${encodeURIComponent(projectId)}"]`;

/** The workspace's address, once the page has moved there and the row says it is open. */
async function atProject(page: Page, projectId: string) {
  await page.waitForURL((url) => url.pathname === `/p/${encodeURIComponent(projectId)}`, {
    timeout: 30_000,
  });
  // `aria-current` is drawn from `usePathname`, so this is the router having followed the address.
  await page.locator(`${rowFor(projectId)}[aria-current="page"]`).waitFor({ timeout: 30_000 });
  // And the page beside the sidebar has moved too: the dashboard's composer is gone.
  await page
    .getByRole("textbox", { name: COMPOSER, exact: true })
    .waitFor({ state: "detached", timeout: 30_000 });
}

async function atDashboard(page: Page) {
  await page.waitForURL((url) => url.pathname === "/dashboard", { timeout: 30_000 });
  await page.getByRole("textbox", { name: COMPOSER, exact: true }).waitFor({ timeout: 30_000 });
}

/**
 * The nodes a sidebar drawn again would replace: the frame's column, the rail inside it, the
 * list's scroller and each shelf's header. Deeper than the column, so a remount of the list alone
 * — which could be served from cache, with no read and no loading state — is still caught.
 */
const SIDEBAR_NODES =
  '.dashboard-sidebar, .dashboard-sidebar > *, .dashboard-sidebar section[aria-label="Session list"], .dashboard-sidebar button[aria-expanded]';

/** Marks the window and the sidebar's nodes, and starts recording the frame's loading states. */
async function mark(page: Page) {
  await page.evaluate(
    ({ token, nodes }) => {
      const column = document.querySelector(".dashboard-sidebar");
      if (column === null) throw new Error("no sidebar on the page");
      const state = window as unknown as FrameState;
      state.__frameCheck = token;
      state.__frameLoads = [];
      for (const node of document.querySelectorAll(nodes))
        Object.assign(node, { __frameCheck: token });
      if (state.__frameObserver !== undefined) return;
      // The frame's own waits: the sign-in gate's, and the sidebar's list. The page beside the
      // sidebar loading its own content is its business, not the frame's.
      const counted = new WeakSet<Element>();
      state.__frameObserver = new MutationObserver(() => {
        for (const status of document.querySelectorAll(
          'main[role="status"], .dashboard-sidebar [role="status"]',
        )) {
          if (counted.has(status)) continue;
          counted.add(status);
          const label = status.getAttribute("aria-label") ?? status.textContent?.trim() ?? "";
          if (/^Loading|Getting your workspace ready/.test(label))
            state.__frameLoads?.push({ label, at: location.pathname });
        }
      });
      state.__frameObserver.observe(document.body, { childList: true, subtree: true });
    },
    { token: MARK, nodes: SIDEBAR_NODES },
  );
}

/** The same window, the same sidebar nodes, and no frame loading state since the last mark. */
async function unchanged(page: Page, step: string) {
  const state = await page.evaluate(
    ({ token, nodes }) => {
      const own = window as unknown as FrameState;
      const drawn = [...document.querySelectorAll(nodes)];
      return {
        window: own.__frameCheck === token,
        sidebar:
          drawn.length > 2 &&
          drawn.every((node) => (node as unknown as FrameState).__frameCheck === token),
        loads: own.__frameLoads ?? [],
      };
    },
    { token: MARK, nodes: SIDEBAR_NODES },
  );
  const problems = [
    ...(state.window ? [] : ["the document was loaded again"]),
    ...(state.sidebar ? [] : ["the sidebar was drawn again (new nodes)"]),
    ...(state.loads.length > 0 ? [`a loading state showed: ${JSON.stringify(state.loads)}`] : []),
  ];
  if (problems.length === 0) {
    console.log(`ok: ${step} — same document, same sidebar nodes, no loading state`);
    return;
  }
  for (const problem of problems) report(`${step}: ${problem}`);
  // Marked again, so the next step is judged on its own.
  await mark(page);
}

/** Waits until the session list has gone five seconds without being read. */
async function quiet(page: Page) {
  let last = Date.now();
  const onRequest = (request: Request) => {
    if (new URL(request.url()).pathname === "/sessions") last = Date.now();
  };
  page.on("request", onRequest);
  const deadline = Date.now() + 60_000;
  try {
    while (Date.now() - last < 5_000) {
      if (Date.now() > deadline) fail("the session list never stopped being read");
      await page.waitForTimeout(500);
    }
  } finally {
    page.off("request", onRequest);
  }
}

async function ensureTwoProjects(page: Page, web: string): Promise<[string, string]> {
  let ids = await projectIds(page);
  if (ids.length < 2) {
    // Through the composer, the way a person starts one, and its turn waited out: a turn still
    // running announces list changes that the moves below would be blamed for.
    await page
      .getByRole("textbox", { name: COMPOSER, exact: true })
      .fill("A second project for the frame check");
    await page.keyboard.press("Enter");
    await page.waitForURL((url) => /^\/p\/(?!new$)[^/]+$/.test(url.pathname), { timeout: 60_000 });
    await page
      .getByRole("button", { name: "Stop", exact: true })
      .waitFor({ state: "hidden", timeout: 60_000 });
    await page.goto(`${web}/dashboard`);
    await hydrated(page);
    await atDashboard(page);
    ids = await projectIds(page);
  }
  const [first, second] = ids;
  if (first === undefined || second === undefined)
    fail("the sidebar lists fewer than two projects");
  return [first, second];
}

async function walk(page: Page, a: string, b: string) {
  await page.locator(rowFor(a)).click();
  await atProject(page, a);
  await unchanged(page, "dashboard → project A");

  await page.getByRole("button", { name: "New session", exact: true }).click();
  await atDashboard(page);
  await unchanged(page, "project A → dashboard");

  await page.locator(rowFor(b)).click();
  await atProject(page, b);
  await unchanged(page, "dashboard → project B");

  // Inside the workspace a switch is a `pushState`: the router has to follow it.
  await page.locator(rowFor(a)).click();
  await atProject(page, a);
  await unchanged(page, "project B → project A (pushState)");

  await page.goBack();
  await atProject(page, b);
  await unchanged(page, "back to project B");
  await page.goForward();
  await atProject(page, a);
  await unchanged(page, "forward to project A");
  await page.goBack();
  await page.goBack();
  await atDashboard(page);
  await unchanged(page, "back to the dashboard");
}

async function check(page: Page, web: string) {
  await page.goto(`${web}/dashboard`);
  await hydrated(page);
  if (new URL(page.url()).pathname.startsWith("/sign-in"))
    fail("not signed in: run `bun run verify-nap signin` first");
  await atDashboard(page);
  await page.locator(PROJECT_ROW).first().waitFor({ timeout: 30_000 });
  const [a, b] = await ensureTwoProjects(page, web);
  // Each opened once before the walk, so neither is unread during it: opening an unread project
  // writes a "seen" mark and reads the list back, and the walk excuses reads after a write — which
  // would also excuse a read a rebuilt sidebar made in the same moment.
  for (const id of [a, b]) {
    await page.goto(`${web}/p/${encodeURIComponent(id)}`);
    await hydrated(page);
    await atProject(page, id);
  }
  await page.goto(`${web}/dashboard`);
  await hydrated(page);
  await atDashboard(page);
  // Started from a quiet list: a title still being written is read for every two seconds.
  await quiet(page);

  let lastWrite = Number.NEGATIVE_INFINITY;
  const listReads: string[] = [];
  const readsAfterWrites: string[] = [];
  const onRequest = (request: Request) => {
    const url = new URL(request.url());
    const at = new URL(page.url()).pathname;
    if (request.method() !== "GET") {
      if (/^\/(sessions|projects)\//.test(url.pathname)) lastWrite = Date.now();
      return;
    }
    if (url.pathname !== "/sessions") return;
    if (Date.now() - lastWrite < WRITE_WINDOW_MS) readsAfterWrites.push(at);
    else listReads.push(at);
  };
  page.on("request", onRequest);
  await mark(page);
  await walk(page, a, b);
  page.off("request", onRequest);

  console.log(
    `note: ${readsAfterWrites.length} session-list reads followed a write (a row marked seen): ${JSON.stringify(readsAfterWrites)}`,
  );
  if (listReads.length > 0)
    report(
      `the session list was read ${listReads.length} times during the moves, with no write before: ${JSON.stringify(listReads)}`,
    );
  else console.log("ok: no session-list read caused by a move");

  // A reload and each deep link still land where they name.
  await page.goto(`${web}/p/${encodeURIComponent(b)}`);
  await hydrated(page);
  await atProject(page, b);
  console.log("ok: a project's deep link opens it");
  await page.reload();
  await hydrated(page);
  await atProject(page, b);
  console.log("ok: a reload of a project stays on it");
  await page.goto(`${web}/dashboard`);
  await hydrated(page);
  await atDashboard(page);
  await page.reload();
  await hydrated(page);
  await atDashboard(page);
  console.log("ok: the dashboard's deep link and reload open it");
  // `/p/new` with no way in recorded is a reload or a typed address: it goes to the dashboard.
  await page.goto(`${web}/p/new`);
  await hydrated(page);
  await atDashboard(page);
  console.log("ok: /p/new on its own returns to the dashboard");
}

async function main() {
  const runFlag = process.argv.slice(2).find((arg) => arg.startsWith("--run="));
  const run = await readRun(await findRunDirectory(runFlag?.slice("--run=".length), "url"));
  const browser = await chromium.connectOverCDP(run.cdp);
  try {
    const context = browser.contexts()[0] ?? fail("The fixture's Chrome has no browser context.");
    const page = context.pages()[0] ?? (await context.newPage());
    await check(page, run.web);
    if (broken.length > 0) fail(`${broken.length} broken:\n- ${broken.join("\n- ")}`);
    console.log("frame check passed");
  } finally {
    // Detaches; the fixture's Chrome keeps running.
    await browser.close();
  }
}

try {
  await main();
} catch (error) {
  console.error(`frame check FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
