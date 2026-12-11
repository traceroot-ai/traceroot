import { describe, expect, it } from "vitest";
import { classifyExternalMedia, formatFieldPath } from "./external-media";

describe("classifyExternalMedia", () => {
  it.each([
    ["https://m.example/a.png", "image", "PNG"],
    ["https://m.example/a.jpg", "image", "JPEG"],
    ["https://m.example/a.jpeg", "image", "JPEG"],
    ["https://m.example/a.webp", "image", "WEBP"],
    ["https://m.example/a.mp4", "video", "MP4"],
    ["https://m.example/a.webm", "video", "WEBM"],
    ["https://m.example/dir/A.PNG", "image", "PNG"],
  ])("classifies %s as %s", (url, kind, format) => {
    expect(classifyExternalMedia(url)).toEqual({ url, kind, format });
  });

  it("matches on the pathname and keeps the signed query string", () => {
    const url = "https://m.example/run.mp4?sig=abc&exp=9#t=1";
    expect(classifyExternalMedia(url)?.url).toBe(url);
    expect(classifyExternalMedia("https://m.example/x?file=a.png")).toBeNull();
  });

  it("leaves extensionless URLs alone unless the block declares a type", () => {
    const url = "https://m.example/signed/abc?sig=1";
    expect(classifyExternalMedia(url)).toBeNull();
    expect(classifyExternalMedia(url, "image")).toEqual({ url, kind: "image", format: "IMAGE" });
  });

  it("lets an extension win over nothing but never over https", () => {
    expect(classifyExternalMedia("http://m.example/a.png")).toBeNull();
    expect(classifyExternalMedia("data:image/png;base64,AAAA")).toBeNull();
    expect(classifyExternalMedia("javascript:alert(1)//a.png")).toBeNull();
    expect(classifyExternalMedia("//m.example/a.png")).toBeNull();
    expect(classifyExternalMedia("/a.png")).toBeNull();
  });

  it("requires the whole value to be one URL", () => {
    expect(classifyExternalMedia(" https://m.example/a.png")).toBeNull();
    expect(classifyExternalMedia("https://m.example/a.png ")).toBeNull();
    expect(classifyExternalMedia("see https://m.example/a.png")).toBeNull();
    expect(classifyExternalMedia("https://m.example/a b.png")).toBeNull();
    expect(classifyExternalMedia("https://user:pass@m.example/a.png")).toBeNull();
    expect(classifyExternalMedia("https://user@m.example/a.png")).toBeNull();
  });

  it("accepts a mixed-case scheme", () => {
    expect(classifyExternalMedia("HTTPS://m.example/a.png")).toEqual({
      url: "HTTPS://m.example/a.png",
      kind: "image",
      format: "PNG",
    });
  });

  it("never treats inherited object members as extensions", () => {
    for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
      expect(classifyExternalMedia(`https://m.example/a.${name}`)).toBeNull();
      expect(classifyExternalMedia(`https://m.example/a.${name}`, "image")).toBeNull();
    }
  });

  it("uses a declared type only when the URL has no extension", () => {
    expect(classifyExternalMedia("https://m.example/a.gif", "image")).toBeNull();
    expect(classifyExternalMedia("https://m.example/a.svg?x=1", "image")).toBeNull();
    expect(classifyExternalMedia("https://m.example/dir.v2/img", "image")?.kind).toBe("image");
    // A supported extension still decides the kind.
    expect(classifyExternalMedia("https://m.example/a.mp4", "image")?.kind).toBe("video");
  });

  it("rejects unsupported formats and malformed input", () => {
    expect(classifyExternalMedia("https://m.example/a.gif")).toBeNull();
    expect(classifyExternalMedia("https://m.example/a.svg")).toBeNull();
    expect(classifyExternalMedia("https://")).toBeNull();
    expect(classifyExternalMedia("")).toBeNull();
    expect(classifyExternalMedia("https://m.example/" + "a".repeat(100_000))).toBeNull();
  });
});

describe("formatFieldPath", () => {
  it("renders keys and indices", () => {
    expect(formatFieldPath(["steps", 0, "frame"])).toBe("steps[0].frame");
    expect(formatFieldPath([0, "a"])).toBe("[0].a");
    expect(formatFieldPath(["a", "b"])).toBe("a.b");
  });

  it("brackets keys that are not plain identifiers", () => {
    expect(formatFieldPath(["odd.key", 1])).toBe('["odd.key"][1]');
    expect(formatFieldPath(["a", "x y"])).toBe('a["x y"]');
  });
});
