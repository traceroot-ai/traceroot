/* global document, innerWidth, Node, getComputedStyle */
import process from "node:process";
import console from "node:console";
// Local fixture HTML only. The color pairs pin the December iPhone Gmail
// simulation used in preview_check.py. It changes live colors, never PNGs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { chromium, webkit } from "playwright";
import { checkNewsletterFooter } from "./newsletter-footer.mjs";

const colors = {
  // source: [background, foreground]
  "0B1015": ["E2E7ED", "FFFFFF"],
  "14B8B0": ["1B6762", "088781"],
  333333: ["BFBFBF", "DEDEDE"],
  "5F646B": ["8D9299", "B1B6BE"],
  777777: ["818181", "A2A2A2"],
  "7D878C": ["6D767B", "8C969B"],
  DFDFDF: ["373737", "4A4A4A"],
  E5484D: ["DB3E46", "F1726E"],
  F4F4F6: ["29292A", "3A3A3C"],
  FFFBF5: ["26231F", "383530"],
  FFFFFF: ["212121", "323232"],
};

// Recolor CSS and bgcolor attributes, without touching links, body text or images.
function dark(html) {
  return html.replace(/\b(?:style|bgcolor)="[^"]*"/gi, (attribute, offset) => {
    // Preserve Resend's default blue only on links containing one image.
    // The image has its own fallback text color, checked below like any other text.
    if (
      attribute === 'style="color:#067df7;text-decoration-line:none"' &&
      html.startsWith("<a ", html.lastIndexOf("<", offset)) &&
      /^[^>]*>\s*<img\b[^>]*>\s*<\/a>/i.test(html.slice(offset + attribute.length))
    )
      return attribute;
    return attribute.replace(
      /(?:(?<![-\w])(color\s*:\s*))?#([a-f\d]{6}|[a-f\d]{3})\b/gi,
      (_, text, hex) => {
        const key = (hex.length === 3 ? hex.replace(/./g, "$&$&") : hex).toUpperCase();
        assert.ok(colors[key], "Add a dark-mode fixture for #" + key);
        return (text ?? "") + "#" + colors[key][text ? 1 : 0];
      },
    );
  });
}

function measure() {
  function brightness(rgb) {
    const [r, g, b] = rgb.match(/[\d.]+/g).map((c) => {
      const v = Number(c) / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  const root = document.documentElement;
  const overflow = Math.max(document.body.scrollWidth, root.scrollWidth) - innerWidth;
  const problems = new Set();
  if (overflow > 0) problems.add("horizontal overflow");
  const images = [...document.images];
  const minRatios = { text: Infinity, button: Infinity, postal: Infinity };
  for (const el of document.body.querySelectorAll("*")) {
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    if (rect.left < -1 || rect.right > innerWidth + 1) problems.add("off-screen " + el.tagName);
    if (el.clientWidth && el.scrollWidth > el.clientWidth + 1)
      problems.add("clipped " + el.tagName);
    const fallback = el.tagName === "IMG" && !el.hasAttribute("src");
    if (fallback && el.alt.trim() && el.scrollHeight > el.clientHeight + 1)
      problems.add("clipped image label: " + el.alt.trim());
    const text = fallback
      ? el.alt.trim()
      : [...el.childNodes]
          .filter((n) => n.nodeType === Node.TEXT_NODE)
          .map((n) => n.textContent.trim())
          .join("");
    if (!text) continue;
    let parent = el;
    while (parent && getComputedStyle(parent).backgroundColor === "rgba(0, 0, 0, 0)")
      parent = parent.parentElement;
    const bg = parent ? getComputedStyle(parent).backgroundColor : "rgb(255,255,255)";
    const fg = getComputedStyle(el).color;
    const high = Math.max(brightness(bg), brightness(fg));
    const low = Math.min(brightness(bg), brightness(fg));
    const ratio = (high + 0.05) / (low + 0.05);
    const key =
      el.matches("a") && getComputedStyle(el).display === "inline-block"
        ? "button"
        : text.includes("989 Market")
          ? "postal"
          : "text";
    minRatios[key] = Math.min(minRatios[key], ratio);
    if (ratio < 4.5) problems.add(key + " contrast " + fg + " on " + bg);
  }
  return {
    overflow,
    minRatios,
    problems: [...problems],
    decoded: images.filter((i) => i.naturalWidth > 0).length,
    imageCount: images.length,
    headerWidth: images[0]?.getBoundingClientRect().width,
    headerHeight: images[0]?.getBoundingClientRect().height,
    headerPixels: images[0]?.naturalWidth,
    linkCount: document.links.length,
  };
}

const args = process.argv.slice(2);
const useWebKit = args[0] === "--webkit";
if (useWebKit) args.shift();
const baseline = args[0] === "--baseline";
if (baseline) args.shift();
const newsletter = args[0] === "--newsletter" ? args[1] : null;
if (newsletter) args.splice(0, 2);
const [out] = args;
assert.ok(
  out && args.length === 1,
  "visual.mjs [--webkit] [--baseline | --newsletter inlined.html] <directory>",
);
const manifest = newsletter
  ? [{ id: "newsletter", mode: "newsletter" }]
  : JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8"));
assert.ok(Array.isArray(manifest) && manifest.length);
// Only the operator chooses input/output directories. A manifest entry is a file stem.
for (const { id } of manifest) {
  assert.ok(typeof id === "string" && /^[a-zA-Z0-9_-]+$/.test(id), "invalid fixture id");
}
const shots = path.join(out, "shots");
fs.mkdirSync(shots, { recursive: true });
const rows = [];
const browser = useWebKit
  ? await webkit.launch({ executablePath: process.env.WEBKIT_PATH })
  : await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const imageStates = ["images", "no-images", "failed-images"];
try {
  const page = await browser.newPage({ serviceWorkers: "block", offline: true });
  await page.route("**/*", (route) => route.abort());
  for (const { id, mode, fact } of manifest) {
    const source = fs.readFileSync(newsletter ?? path.join(out, id + ".html"), "utf8");
    const originalLinks = (source.match(/<a\s[^>]*href=/gi) ?? []).length;
    for (const theme of ["light", "dark"]) {
      const themed = theme === "dark" ? dark(source) : source;
      for (const quote of [false, true]) {
        let doc = quote
          ? themed.replace(/<head\b[^>]*>[\s\S]*?<\/head>/i, "<head></head>")
          : themed;
        // Never load third-party resources or execute content in an imported draft.
        doc = doc.replace(
          /<head[^>]*>/i,
          `$&<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: cid: https://blocked.invalid; style-src 'unsafe-inline'">`,
        );
        await page.setContent(doc);
        if (!newsletter) {
          // Check rendered text so an attribute or comment cannot satisfy the fixture.
          const body = await page.locator("body").innerText();
          assert.ok(fact && body.includes(fact), id + " missing HTML text: " + fact);
        }
        for (const imageState of imageStates) {
          const blocked = imageState !== "images";
          // A missing src and a failed resource use different layout paths in WebKit.
          await page.evaluate(
            async ({ imageState, stock }) => {
              const images = [...document.images];
              for (const [index, img] of images.entries()) {
                if (imageState === "no-images") img.removeAttribute("src");
                if (imageState === "failed-images")
                  img.src =
                    stock && index === 0
                      ? "cid:unresolved@mail.traceroot.ai"
                      : "https://blocked.invalid/" + index;
              }
              await Promise.all(images.map((i) => i.decode().catch(() => {})));
            },
            { imageState, stock: mode === "stock" },
          );
          for (const width of [320, 390, 680]) {
            await page.setViewportSize({ width, height: 900 });
            for (const systemFont of [false, true]) {
              const style = systemFont
                ? await page.addStyleTag({
                    content: "* { font-family: Arial, sans-serif !important }",
                  })
                : null;
              const result = await page.evaluate(measure);
              if (result.linkCount !== originalLinks || !originalLinks)
                result.problems.push("links missing");
              if (result.decoded !== (blocked ? 0 : result.imageCount))
                result.problems.push("image failed to load");
              if (!baseline && (mode === "stock" || mode === "newsletter")) {
                if (result.headerHeight > 168) result.problems.push("header exceeds 168px");
                if (
                  !blocked &&
                  (result.headerPixels !== 1120 ||
                    result.headerWidth < 280 ||
                    result.headerWidth > 560 ||
                    Math.abs(result.headerHeight - result.headerWidth * 0.3) > 1)
                )
                  result.problems.push("header size");
              }
              if (newsletter) result.problems.push(...(await page.evaluate(checkNewsletterFooter)));
              const row = { id, width, theme, quote, blocked, imageState, systemFont, ...result };
              const captureFallback =
                quote && (width === 390 || (mode === "newsletter" && width === 320));
              if (!systemFont && (!blocked || captureFallback)) {
                row.shot =
                  [id, width, theme, quote ? "quote" : "original", imageState].join("-") +
                  (useWebKit ? "-webkit.png" : ".png");
                await page.screenshot({ path: path.join(shots, row.shot), fullPage: true });
              }
              rows.push(row);
              if (style) await style.evaluate((node) => node.remove());
            }
          }
        }
      }
    }
  }
} finally {
  await browser.close();
}
fs.writeFileSync(
  path.join(out, useWebKit ? "visual-webkit.json" : "visual.json"),
  JSON.stringify(rows, null, 2),
);
const bad = rows.filter((r) => r.problems.length);
console.log(manifest.length, "samples,", rows.length, "states,", bad.length, "with findings");
assert.equal(rows.length, manifest.length * 24 * imageStates.length);
if (baseline) {
  assert.ok(
    bad.some((r) => r.quote && r.width === 390 && r.overflow > 0),
    "original quote regression was not reproduced",
  );
  assert.ok(
    bad.some((r) => r.minRatios.button < 2.5),
    "original label regression was not reproduced",
  );
  assert.ok(
    bad.some((r) => r.minRatios.postal < 4.5),
    "original footer regression was not reproduced",
  );
} else if (bad.length) {
  console.error(bad.slice(0, 3));
  process.exitCode = 1;
}
