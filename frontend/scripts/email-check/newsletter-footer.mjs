/* global document */
// Runs inside each browser on both the built issue and any inlined Resend export.
export function checkNewsletterFooter() {
  const problems = [];
  function visible(el) {
    if (!el?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  }

  const unsubscribe = document.querySelector('a[href="{{{RESEND_UNSUBSCRIBE_URL}}}"]');
  if (!visible(unsubscribe) || unsubscribe.innerText.trim() !== "Unsubscribe from product emails")
    problems.push("unsubscribe action not visible");

  const logo = document.querySelector('img[alt="traceroot"]');
  if (!logo || logo.getBoundingClientRect().height > 28)
    problems.push("footer logo exceeds 28px or is missing");

  // Failed image requests can hide alt text entirely. The link itself must identify the site.
  const links = [...document.links].filter((a) => a.querySelector("img"));
  for (const name of ["GitHub", "Discord", "LinkedIn", "X"]) {
    const link = links.find((a) => a.innerText.trim() === name);
    if (!visible(link)) {
      problems.push("missing footer link label: " + name);
      continue;
    }
    const icon = link.querySelector("img");
    if (icon.naturalWidth) {
      const box = icon.getBoundingClientRect();
      if (!visible(icon) || box.width !== 28 || box.height !== 28)
        problems.push("footer icon must be 28 × 28: " + name);
    }
  }
  return problems;
}
