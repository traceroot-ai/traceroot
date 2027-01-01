// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { JsonRenderer } from "./JsonRenderer";
import { ContentRenderer } from "./ContentRenderer";
import { AttachmentSourceContext } from "./inline-media";

afterEach(() => cleanup());

const PNG = "https://media.example/frame.png?sig=abc&exp=9";
const MP4 = "https://media.example/run.mp4?sig=def&exp=9";

const media = () => ({
  imgs: document.querySelectorAll("img"),
  videos: document.querySelectorAll("video"),
});

describe("external media previews", () => {
  it("renders only a button while collapsed: no img or video element exists", () => {
    render(<JsonRenderer externalMedia value={{ steps: [{ frame: PNG }], rec: MP4 }} />);
    expect(
      screen.getByRole("button", { name: /Image preview for steps\[0\]\.frame/ }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: /Video preview for rec/ })).toBeTruthy();
    expect(media().imgs.length).toBe(0);
    expect(media().videos.length).toBe(0);
    // The URL text is untouched.
    expect(screen.getByText(`"${PNG}"`)).toBeTruthy();
  });

  it("is off unless enabled", () => {
    render(<JsonRenderer value={{ frame: PNG }} />);
    expect(screen.queryByRole("button", { name: /preview/ })).toBeNull();
  });

  it("opens one image with the full signed URL and the field path in the header", () => {
    render(<JsonRenderer externalMedia value={{ steps: [{ frame: PNG }], rec: MP4 }} />);
    fireEvent.click(screen.getByRole("button", { name: /Image preview for steps\[0\]\.frame/ }));
    const img = document.querySelector("img")!;
    expect(img.getAttribute("src")).toBe(PNG);
    expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(media().videos.length).toBe(0);
    expect(screen.getAllByText("steps[0].frame").length).toBeGreaterThan(0);
  });

  it("opens a paused video with metadata preload and native controls", () => {
    render(<JsonRenderer externalMedia value={{ artifacts: [{ recording: MP4 }] }} />);
    fireEvent.click(
      screen.getByRole("button", { name: /Video preview for artifacts\[0\]\.recording/ }),
    );
    const video = document.querySelector("video")!;
    expect(video.getAttribute("src")).toBe(MP4);
    expect(video.getAttribute("preload")).toBe("metadata");
    expect(video.hasAttribute("controls")).toBe(true);
    expect(video.hasAttribute("autoplay")).toBe(false);
  });

  it("closing unmounts the media", () => {
    render(<JsonRenderer externalMedia value={{ rec: MP4 }} />);
    fireEvent.click(screen.getByRole("button", { name: /Video preview for rec/ }));
    expect(media().videos.length).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: /Close preview for rec/ }));
    expect(media().videos.length).toBe(0);
  });

  it("keeps duplicate URLs attached to their own fields", () => {
    render(<JsonRenderer externalMedia value={{ a: PNG, b: { c: [PNG] } }} />);
    fireEvent.click(screen.getByRole("button", { name: /Image preview for b\.c\[0\]/ }));
    expect(document.querySelectorAll("img").length).toBe(1);
    expect(screen.queryByRole("button", { name: /Close preview for a$/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Image preview for a$/ })).toBeTruthy();
  });

  it("keeps the path through a stringified JSON value", () => {
    render(<JsonRenderer externalMedia value={{ payload: JSON.stringify({ frame: PNG }) }} />);
    expect(screen.getByRole("button", { name: /Image preview for payload\.frame/ })).toBeTruthy();
  });

  it("previews an extensionless URL only when its content block declares an image", () => {
    const url = "https://media.example/signed/abc?sig=1";
    render(
      <JsonRenderer
        externalMedia
        value={[
          { type: "input_image", image_url: url },
          { type: "image_url", image_url: { url } },
          { type: "text", image_url: url },
          { frame: url },
        ]}
      />,
    );
    expect(
      screen
        .getAllByRole("button", { name: /Image preview/ })
        .map((b) => b.getAttribute("aria-label")),
    ).toEqual(["Image preview for [0].image_url", "Image preview for [1].image_url.url"]);
  });

  it("previews an extensionless URL in an Anthropic url image source", () => {
    const url = "https://media.example/signed/abc?sig=1";
    render(
      <JsonRenderer
        externalMedia
        value={JSON.stringify({
          messages: [
            {
              role: "user",
              content: [
                { type: "image", source: { type: "url", url } },
                { type: "document", source: { type: "url", url } },
                { type: "text", text: "What is in this image?" },
              ],
            },
          ],
        })}
      />,
    );
    expect(
      screen
        .getAllByRole("button", { name: /Image preview/ })
        .map((b) => b.getAttribute("aria-label")),
    ).toEqual(["Image preview for messages[0].content[0].source.url"]);
  });

  it("previews extensionless URLs in GenAI semconv uri parts by their modality", () => {
    const url = "https://media.example/signed/abc?sig=1";
    render(
      <JsonRenderer
        externalMedia
        value={JSON.stringify([
          {
            role: "user",
            parts: [
              { type: "text", content: "Describe these." },
              { type: "uri", modality: "image", mime_type: "image/png", uri: url },
              { type: "uri", modality: "video", uri: url },
              { type: "uri", modality: "image", mime_type: "image/gif", uri: url },
              { type: "uri", modality: "audio", uri: url },
            ],
          },
        ])}
      />,
    );
    expect(
      screen
        .getAllByRole("button", { name: /preview for/ })
        .map((b) => b.getAttribute("aria-label")),
    ).toEqual(["Image preview for [0].parts[1].uri", "Video preview for [0].parts[2].uri"]);
    fireEvent.click(screen.getByRole("button", { name: "Video preview for [0].parts[2].uri" }));
    expect(document.querySelector("video")!.getAttribute("src")).toBe(url);
  });

  it("gives http and unsupported URLs no button", () => {
    render(
      <JsonRenderer
        externalMedia
        value={{
          a: "http://media.example/a.png",
          b: "https://media.example/a.gif",
          c: "https://media.example/x",
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: /preview/ })).toBeNull();
  });

  it("shows an error for a failed image and leaves the URL and siblings usable", () => {
    render(<JsonRenderer externalMedia value={{ a: PNG, b: MP4 }} />);
    fireEvent.click(screen.getByRole("button", { name: /Image preview for a/ }));
    fireEvent.error(document.querySelector("img")!);
    expect(screen.getByText(/Couldn.t load this image/)).toBeTruthy();
    expect(screen.getByText(`"${PNG}"`)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Video preview for b/ }));
    expect(document.querySelectorAll("video").length).toBe(1);
  });

  it("shows an error for a failed video", () => {
    render(<JsonRenderer externalMedia value={{ b: MP4 }} />);
    fireEvent.click(screen.getByRole("button", { name: /Video preview for b/ }));
    fireEvent.error(document.querySelector("video")!);
    expect(screen.getByText(/Couldn.t load this video/)).toBeTruthy();
  });

  it("works for a bare URL as the whole value, with an empty path label", () => {
    render(<ContentRenderer externalMedia content={JSON.stringify(PNG)} />);
    expect(screen.getByRole("button", { name: /Image preview/ })).toBeTruthy();
  });

  it("keeps existing base64 and attachment rendering ahead of URL classification", () => {
    const DATA_URI = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
    render(<JsonRenderer externalMedia value={{ a: DATA_URI }} />);
    expect(document.querySelector("img")!.getAttribute("src")).toBe(DATA_URI);
    expect(screen.queryByRole("button", { name: /preview/ })).toBeNull();
  });

  it("falls back to a titled dialog for a top-level URL when enlarging", () => {
    render(<ContentRenderer externalMedia content={JSON.stringify(PNG)} />);
    fireEvent.click(screen.getByRole("button", { name: /Image preview/ }));
    fireEvent.click(screen.getByRole("button", { name: /Enlarge image/ }));
    expect(screen.getByRole("dialog").querySelector("h2")?.textContent).toBe("(value)");
  });

  it("shows the failure when the enlarged image fails to load, and closes the dialog", () => {
    render(<JsonRenderer externalMedia value={{ a: PNG }} />);
    fireEvent.click(screen.getByRole("button", { name: /Image preview for a/ }));
    fireEvent.click(screen.getByRole("button", { name: /Enlarge image for a/ }));
    const dialog = screen.getByRole("dialog");
    fireEvent.error(dialog.querySelector("img")!);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText(/Couldn.t load this image/)).toBeTruthy();
    expect(document.querySelectorAll("img").length).toBe(0);
    expect(screen.getByText(`"${PNG}"`)).toBeTruthy();
  });

  it("still renders a stored attachment through its span route, with previews on", () => {
    const hash = "ab".repeat(32);
    const ref = `traceroot-attachment://v1/sha256/${hash}?bytes=68&mime=image/png`;
    render(
      <AttachmentSourceContext.Provider value={{ projectId: "p", traceId: "t", spanId: "s" }}>
        <JsonRenderer externalMedia value={{ shot: ref, url: PNG }} />
      </AttachmentSourceContext.Provider>,
    );
    const stored = document.querySelector('img[alt="Span image"]')!;
    expect(stored.getAttribute("src")).toBe(`/api/projects/p/traces/t/spans/s/attachments/${hash}`);
    // Only the external URL gets a button.
    expect(screen.getAllByRole("button", { name: /preview for/ })).toHaveLength(1);
  });

  it("still renders inline base64 images and audio, with previews on", () => {
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
    const audio = `SUQz${"A".repeat(96)}`;
    render(<JsonRenderer externalMedia value={{ a: png, b: audio }} />);
    expect(document.querySelector('img[alt="Inline image"]')!.getAttribute("src")).toBe(png);
    expect(document.querySelector("audio")).not.toBeNull();
    expect(screen.queryByRole("button", { name: /preview for/ })).toBeNull();
  });
});
