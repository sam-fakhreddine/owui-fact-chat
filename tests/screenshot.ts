// Signs in, asks Fact Friend one question in the real browser UI, and saves screenshots of the answer
// at phone width (390x844) and desktop width (1440x900) into outputs/.
// Needs: pnpm install, then pnpm exec playwright install chromium (once).
// Run: node tests/screenshot.ts ["question"]
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { ROOT, loadDotEnv, optional, required } from "../scripts/lib/env.ts";

const QUESTION = process.argv[2] ?? "Who designed the Eiffel Tower, and in what year was it finished?";
const ANSWER_TIMEOUT_MS = 900_000;
const STABLE_MS = 10_000;   // the answer counts as finished when its text has not changed for this long
const OUT = join(ROOT, "outputs");
const VIEWPORTS = [
  { slug: "fact-friend-answer-mobile", width: 390, height: 844 },
  { slug: "fact-friend-answer-desktop", width: 1440, height: 900 },
];

async function signIn(page: Page, url: string): Promise<void> {
  await page.goto(`${url}/auth`, { waitUntil: "networkidle" });
  await page.fill("#email", required("ADMIN_EMAIL"));
  await page.fill("#password", required("ADMIN_PASSWORD"));
  await page.press("#password", "Enter");
  await page.waitForSelector("#chat-input", { timeout: 60_000 });
  // First sign-in shows a "What's New" dialog over the chat box.
  const whatsNew = page.locator('div[role="dialog"][aria-label^="What\'s New"]');
  if (await whatsNew.count()) {
    await page.keyboard.press("Escape");
    await whatsNew.waitFor({ state: "detached", timeout: 10_000 }).catch(async () => {
      await whatsNew.locator("button").last().click();
    });
  }
}

async function waitForAnswer(page: Page): Promise<string> {
  const deadline = Date.now() + ANSWER_TIMEOUT_MS;
  let last = "";
  let sameSince = Date.now();
  while (Date.now() < deadline) {
    await page.waitForTimeout(2000);
    const text = (await page.locator(".chat-assistant").last().innerText().catch(() => "")).trim();
    const busy = await page.locator('button[aria-label="Stop"], #stop-response-button').count();
    if (text !== last) {
      last = text;
      sameSince = Date.now();
    } else if (text.length > 40 && busy === 0 && Date.now() - sameSince > STABLE_MS) {
      return text;
    }
  }
  throw new Error(`no finished answer within ${ANSWER_TIMEOUT_MS / 1000} s`);
}

async function main(): Promise<void> {
  loadDotEnv();
  const url = optional("OWUI_URL", `http://127.0.0.1:${optional("OWUI_PORT", "12800")}`);
  mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: VIEWPORTS[0] });
    await signIn(page, url);
    await page.locator("#chat-input").click();
    await page.keyboard.type(QUESTION);
    await page.keyboard.press("Enter");
    const answer = await waitForAnswer(page);
    console.log(`Answer:\n${answer}\n`);
    for (const vp of VIEWPORTS) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.waitForTimeout(1500);
      const file = join(OUT, `${vp.slug}.png`);
      await page.screenshot({ path: file, fullPage: false });
      console.log(`saved ${file}`);
    }
    // A source named in the text, or Open WebUI's "N Sources" chip, which appears only when a lookup sent sources.
    const cited = /wikipedia|https?:\/\//i.test(answer) || /\b\d+ Sources?\b/.test(answer);
    console.log(cited ? "PASS: the answer cites a source." : "FAIL: no source in the answer.");
    process.exitCode = cited ? 0 : 1;
  } finally {
    await browser.close();
  }
}

main().catch((e) => {
  console.error(`screenshot failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(2);
});
