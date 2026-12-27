import { afterEach, beforeEach } from "vitest";

const isCaseGroup = (el: Element) => el.tagName === "TBODY" && el.hasAttribute("data-index");
const linesIn = (group: Element) => group.querySelectorAll(":scope > tr").length;

/** A section of the table's height in this layout: a case group's lines, or the room held
 *  for cases not drawn. */
function sectionHeight(section: Element, line: number): number {
  if (isCaseGroup(section)) return linesIn(section) * line;
  const room = section.querySelector<HTMLElement>(":scope > tr > td[style]");
  return section.getAttribute("aria-hidden") === "true" && room
    ? parseFloat(room.style.height || "0")
    : 0;
}

/** Where a section of the comparison table starts in its scroll area, in this layout. */
export function topInTable(section: Element, line = 30): number {
  let top = 0;
  for (const s of section.parentElement?.children ?? []) {
    if (s === section) break;
    top += sectionHeight(s, line);
  }
  return top;
}

/** The comparison table's height in this layout. */
export const tableHeight = (table: Element, line = 30) =>
  [...table.children].reduce((sum, s) => sum + sectionHeight(s, line), 0);

/**
 * jsdom lays nothing out: every box measures 0 px. The comparison table draws only the case
 * groups near the screen, measured against its scroll area, so in jsdom it would draw none.
 * `layOutTable` stands in for a browser's layout until the function it returns is called:
 *
 *  - the table's scroll area (the element holding the table) is `viewport` px tall, by
 *    default tall enough for every case a test draws, and `scrollTo` scrolls it, firing
 *    `scroll`;
 *  - each case group (a `tbody` the window drew) is `line` px per line;
 *  - focusing something in a case group scrolls its line into view, as a browser does.
 *
 * Nothing else changes size: the head and summary measure 0 px, so the cases start at the
 * top of the scroll area.
 */
export function layOutTable({ viewport = 1_000_000, line = 30 } = {}): () => void {
  const isScrollArea = (el: Element) => el.firstElementChild?.tagName === "TABLE";

  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  const undo: (() => void)[] = [];
  const patch = (name: string, size: (el: HTMLElement) => number | null) => {
    const own = Object.getOwnPropertyDescriptor(HTMLElement.prototype, name);
    let base: object | null = HTMLElement.prototype;
    let inherited: PropertyDescriptor | undefined;
    while (base && !inherited) {
      inherited = Object.getOwnPropertyDescriptor(base, name);
      base = Object.getPrototypeOf(base);
    }
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      get(this: HTMLElement) {
        return size(this) ?? inherited?.get?.call(this) ?? 0;
      },
    });
    undo.push(() => {
      if (own) Object.defineProperty(HTMLElement.prototype, name, own);
      else delete proto[name];
    });
  };

  const height = (el: HTMLElement) =>
    isScrollArea(el) ? viewport : isCaseGroup(el) ? linesIn(el) * line : null;
  patch("offsetHeight", height);
  patch("clientHeight", height);
  patch("offsetWidth", (el) => (isScrollArea(el) ? 1440 : null));
  patch("clientWidth", (el) => (isScrollArea(el) ? 1440 : null));
  // Room to scroll to any case.
  patch("scrollHeight", (el) => (isScrollArea(el) ? 100_000_000 : null));

  // As in a browser, a scroll that doesn't move fires no `scroll`.
  const scrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");
  proto.scrollTo = function (this: HTMLElement, to?: ScrollToOptions | number, y?: number) {
    const top = typeof to === "number" ? y : to?.top;
    if (top === undefined || Math.max(0, top) === this.scrollTop) return;
    this.scrollTop = Math.max(0, top);
    this.dispatchEvent(new Event("scroll"));
  };
  undo.push(() => {
    if (scrollTo) Object.defineProperty(HTMLElement.prototype, "scrollTo", scrollTo);
    else delete proto.scrollTo;
  });

  const onFocus = (e: Event) => {
    const target = e.target as Element | null;
    const group = target?.closest?.("tbody[data-index]");
    const area = group?.closest("table")?.parentElement;
    const at = target?.closest("tr");
    if (!group || !area || !at) return;
    const lines = [...group.querySelectorAll(":scope > tr")];
    const lineTop = topInTable(group, line) + Math.max(0, lines.indexOf(at)) * line;
    const shown = area.scrollTop;
    if (lineTop < shown) area.scrollTo({ top: lineTop });
    else if (lineTop + line > shown + viewport) area.scrollTo({ top: lineTop + line - viewport });
  };
  document.addEventListener("focusin", onFocus, true);
  undo.push(() => document.removeEventListener("focusin", onFocus, true));

  return () => {
    for (const u of undo.splice(0).reverse()) u();
  };
}

/** `layOutTable` around every test in the file. */
export function withTableLayout(options?: Parameters<typeof layOutTable>[0]) {
  let restore = () => {};
  beforeEach(() => {
    restore = layOutTable(options);
  });
  afterEach(() => restore());
}
