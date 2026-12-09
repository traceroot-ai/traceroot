import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { chromium } from "playwright";
import { checkNewsletterFooter } from "./newsletter-footer.mjs";

test("reject a manifest path before reading HTML or creating screenshots", (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "email-check-"));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify([{ id: "../other" }]));
  const result = spawnSync(process.execPath, [path.join(import.meta.dirname, "visual.mjs"), out], {
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /invalid fixture id/);
  assert.deepEqual(fs.readdirSync(out), ["manifest.json"]);
});

test("the rendered newsletter catches CSS-only regressions with intact links and dimensions", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, viewport: { width: 390, height: 900 } });
  const pixel = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
  await page.setContent(`
    <a href="/"><img src="${pixel}" width="111" height="28" alt="traceroot"></a>
    ${["GitHub", "Discord", "LinkedIn", "X"]
      .map(
        (name) =>
          `<a href="/${name}"><img src="${pixel}" width="28" height="28" alt=""><br>${name}</a>`,
      )
      .join("")}
    <a href="{{{RESEND_UNSUBSCRIBE_URL}}}">Unsubscribe from product emails</a>
  `);
  assert.deepEqual(await page.evaluate(checkNewsletterFooter), []);
  for (const [css, message] of [
    ['a[href="/GitHub"] img { width:48px;height:48px }', "footer icon must be 28 × 28: GitHub"],
    ['a[href*="UNSUBSCRIBE"] { display:none }', "unsubscribe action not visible"],
    ['a[href="/Discord"] { visibility:hidden }', "missing footer link label: Discord"],
    ['img[alt="traceroot"] { height:111px }', "footer logo exceeds 28px or is missing"],
  ]) {
    const style = await page.addStyleTag({ content: css });
    assert.deepEqual(await page.evaluate(checkNewsletterFooter), [message]);
    await style.evaluate((el) => el.remove());
  }
});
