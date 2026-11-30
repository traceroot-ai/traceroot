import { expect, it, onTestFinished, vi } from "vitest";

const links = vi.hoisted(() => ({
  NEXT_PUBLIC_DOCS_URL: "https://docs.example.com",
  NEXT_PUBLIC_GITHUB_REPO_URL: "https://github.com/example/repo",
}));
vi.mock("@/env.client", () => ({ clientEnv: links }));

import { LINK_STYLE as LINK } from "./copy";
import { displayFirstName, renderWelcome } from "./render";

const base = {
  firstName: "Lucas",
  unsubscribeUrl: "https://app.example.com/api/email/unsubscribe?t=abc.def&src=mail",
  appUrl: "https://app.example.com",
};
it.each([
  ["LQ", "LQ"],
  ["lucas qiu", "lucas"],
  ["  Mary-Jane O'Neil ", "Mary-Jane"],
  ["曾", null],
  ["john.doe", null],
  [null, null],
])("displayFirstName(%j) is %j", (name, expected) => {
  expect(displayFirstName(name)).toBe(expected);
});

it("renders text with the greeting, bullets and raw opt-out URL, and html with escaped name, list, code and links", () => {
  const { subject, text } = renderWelcome(base);
  expect(subject).toBe("Making the most of traceroot");
  expect(text.startsWith("Hi Lucas,\n")).toBe(true);
  expect(text).toContain(
    "try now:\n- Install the CLI: `npm install -g traceroot-cli` → `traceroot login`\n- Ask",
  );
  expect(text).toContain(
    `\n- Prefer a UI? The web app (${base.appUrl}) and docs (${links.NEXT_PUBLIC_DOCS_URL}) are always there\n`,
  );
  expect(text).toContain(
    "traceroot is open source. Don't forget to star ⭐ our repo on GitHub (https://github.com/example/repo)!",
  );
  expect(text).toContain(`hear from us again, let us know: ${base.unsubscribeUrl}`);
  expect(text).toContain("\nBest,\nThe traceroot Devs\n");
  expect(text).not.toContain("Discord");
  expect(renderWelcome({ ...base, firstName: null }).text.startsWith("Hi,\n")).toBe(true);
  const { html } = renderWelcome({ ...base, firstName: "<b>x" });
  expect(html).toContain("Hi &lt;b&gt;x,");
  expect(html).toContain(
    "try now:</p><ul><li>Install the CLI: <code>npm install -g traceroot-cli</code> → <code>traceroot login</code></li><li>Ask",
  );
  expect(html).toContain(
    `<li>Prefer a UI? The <a href="${base.appUrl}" ${LINK}>web app</a> and <a href="https://docs.example.com" ${LINK}>docs</a> are always there</li></ul>`,
  );
  expect(html.match(/<li>/g)).toHaveLength(3);
  expect(html).toContain(
    `<p>traceroot is open source. Don&#39;t forget to <a href="https://github.com/example/repo" ${LINK}>star ⭐ our repo on GitHub</a>!</p>`,
  );
  expect(html).toContain("<p>Best,<br>The traceroot Devs</p>");
  // The note itself, under the header: no Markdown left over.
  const note = html
    .slice(html.indexOf("<!-- header:end -->") + "<!-- header:end -->".length)
    .replace(/<!--[\s\S]*?-->/g, "");
  expect(note).not.toMatch(/\[|- |Discord/);
  expect(html).toContain(
    `<a href="${base.unsubscribeUrl.replace(/&/g, "&amp;")}" ${LINK}>let us know</a>.`,
  );
  // A short note in the card: the note's own body is paragraphs and a list, no tables.
  expect(note.slice(0, note.lastIndexOf("</td></tr></table>"))).not.toContain("<table");
});

it("signs off with the logo at its own proportions", () => {
  // The default logo, whatever the environment running the tests configures.
  vi.stubEnv("NEXT_PUBLIC_LOGO_URL", "");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const { html } = renderWelcome({
    firstName: null,
    appUrl: "https://app",
    unsubscribeUrl: "https://u",
  });
  // The last logo: the one under the sign-off (the header's wordmark comes first).
  const logo = html.match(/<img [^>]*alt="traceroot"[^>]*>/g)?.at(-1) ?? "";

  // 572x144 drawn 30px tall; a fixed 106x20 squeezed it.
  expect(logo).toContain('width="119" height="30"');
  expect(logo).toMatch(/height: 30px; width: auto;/);
});

it("signs off with the plated square mark where the released chart configures its icon", () => {
  vi.stubEnv(
    "NEXT_PUBLIC_LOGO_URL",
    "https://raw.githubusercontent.com/traceroot-ai/traceroot/main/frontend/ui/public/images/traceroot_icon.png",
  );
  try {
    const { html } = renderWelcome({
      firstName: null,
      appUrl: "https://app",
      unsubscribeUrl: "https://u",
    });
    // The last logo: the one under the sign-off (the header's wordmark comes first).
    const logo = html.match(/<img [^>]*alt="traceroot"[^>]*>/g)?.at(-1) ?? "";

    expect(logo).toContain("/frontend/ui/public/images/traceroot_icon_email.png");
    expect(logo).toContain('width="30" height="30"');
  } finally {
    vi.unstubAllEnvs();
  }
});
