import { describe, expect, it } from "vitest";
import {
  countHiddenCharacters,
  showHiddenCharacters,
  splitHiddenCharacters,
} from "./hidden-characters";

describe("hidden and bidirectional characters in a reviewed diff", () => {
  it.each([
    ["the bidirectional embeddings and overrides", "\u202A\u202B\u202C\u202D\u202E"],
    ["the bidirectional isolates", "\u2066\u2067\u2068\u2069"],
    ["the direction marks", "\u200E\u200F\u061C"],
    ["the zero-width characters", "\u200B\u200C\u200D\u2060\uFEFF"],
    ["a soft hyphen and an invisible tag character", "\u00AD\u{E0041}"],
    ["the line and paragraph separators", "\u2028\u2029"],
  ])("flags %s", (_label, characters) => {
    expect(countHiddenCharacters(`a${characters}b`)).toBe([...characters].length);
  });

  it("leaves tabs, carriage returns and visible text from any script alone", () => {
    expect(countHiddenCharacters("\tconst café = '中文 😀 привет';\r")).toBe(0);
  });

  it("splits a line into its visible text and each hidden character's code point", () => {
    expect(splitHiddenCharacters("ok \u202E|| true\u{E0041}")).toEqual([
      { text: "ok ", codePoint: null },
      { text: "\u202E", codePoint: "U+202E" },
      { text: "|| true", codePoint: null },
      { text: "\u{E0041}", codePoint: "U+E0041" },
    ]);
    expect(splitHiddenCharacters("plain")).toEqual([{ text: "plain", codePoint: null }]);
    expect(splitHiddenCharacters("")).toEqual([]);
  });

  it("writes a label with each hidden character as its code point", () => {
    expect(showHiddenCharacters("src/r\u202Eouter.ts")).toBe("src/r<U+202E>outer.ts");
    expect(showHiddenCharacters("src/router.ts")).toBe("src/router.ts");
  });
});
