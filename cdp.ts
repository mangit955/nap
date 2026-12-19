/**
 * Two things the verify-nap driver has no command for, done on the fixture's own Chrome.
 *
 *   bun cdp.ts <run-dir> select <name>          ⌘-clicks the session row link whose name contains <name>
 *   bun cdp.ts <run-dir> menu <name> <png>        right-clicks that row and captures its open menu
 *   bun cdp.ts <run-dir> record <out-dir> <sec> screencasts the open page for <sec> seconds as JPEG frames
 *
 * Run from apps/verify-nap so playwright-core resolves.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { chromium } from "playwright-core";

const [runDir = "", command = "", arg = "", seconds = "30", extra = ""] = process.argv.slice(2);
const run = JSON.parse(await readFile(`${runDir}/run.json`, "utf8")) as { cdp: string };
const browser = await chromium.connectOverCDP(run.cdp);
const page = browser.contexts()[0]?.pages()[0];
if (!page) throw new Error("no page");

if (command === "select") {
  await page
    .getByRole("link", { name: arg, exact: false })
    .first()
    .click({ modifiers: ["Meta"] });
  console.log("selected", arg);
} else if (command === "menu") {
  // The session menu closes on window blur, which a driver detaching causes: open and capture it
  // in one connection. `seconds` is the PNG path here.
  await page.getByRole("link", { name: arg, exact: false }).first().click({ button: "right" });
  await page.getByRole("menu", { name: `Actions for ${arg}` }).waitFor();
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  await page.waitForTimeout(300);
  await page.screenshot({ path: seconds });
  await page.keyboard.press("Escape");
  console.log("menu captured", seconds);
} else if (command === "button-menu") {
  // A details menu closes on resize, which every driver command causes by reapplying the
  // viewport: open it and capture it in one connection. Args: <button name> <menu name> <png>.
  await page.getByRole("button", { name: arg, exact: true }).click();
  await page.getByRole("menu", { name: seconds, exact: true }).waitFor();
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  await page.waitForTimeout(300);
  await page.screenshot({ path: extra });
  await page.keyboard.press("Escape");
  await page.getByRole("menu", { name: seconds, exact: true }).waitFor({ state: "hidden" });
  console.log("menu captured", extra);
} else if (command === "open-folds") {
  // Opens every finished turn's "Worked for" fold, top to bottom, so the tool calls show.
  const folds = page.getByRole("button", { name: /^Worked for / });
  const count = await folds.count();
  for (let i = 0; i < count; i += 1) await folds.nth(i).click();
  await page.waitForTimeout(800);
  console.log(`opened ${count} folds`);
} else if (command === "record") {
  await mkdir(arg, { recursive: true });
  const session = await browser.contexts()[0]?.newCDPSession(page);
  if (!session) throw new Error("no session");
  let n = 0;
  const started = Date.now();
  const times: string[] = [];
  session.on("Page.screencastFrame", async (frame) => {
    n += 1;
    const name = `frame-${String(n).padStart(5, "0")}.jpg`;
    await writeFile(`${arg}/${name}`, Buffer.from(frame.data, "base64"));
    times.push(`file '${name}'\nduration ${((Date.now() - started) / 1000).toFixed(3)}`);
    await session.send("Page.screencastFrameAck", { sessionId: frame.sessionId });
  });
  await session.send("Page.startScreencast", { format: "jpeg", quality: 85, everyNthFrame: 1 });
  await new Promise((resolve) => setTimeout(resolve, Number(seconds) * 1000));
  await session.send("Page.stopScreencast");
  await writeFile(`${arg}/times.txt`, times.join("\n"));
  console.log(`${n} frames`);
}
await browser.close().catch(() => {});
process.exit(0);
