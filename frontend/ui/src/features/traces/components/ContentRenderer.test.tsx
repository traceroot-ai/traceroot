// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ContentRenderer } from "./ContentRenderer";

afterEach(() => cleanup());

describe("ContentRenderer long numbers", () => {
  it("shows an id past 2^53 with every digit", () => {
    render(<ContentRenderer content='{"user_id":1234567890123456789}' />);
    expect(screen.getByText("1234567890123456789")).toBeDefined();
  });

  it("shows one inside a JSON string with every digit", () => {
    render(<ContentRenderer content={JSON.stringify({ body: '{"id":9007199254740993}' })} />);
    expect(screen.getByText("9007199254740993")).toBeDefined();
  });

  it("shows a bare one with every digit", () => {
    render(<ContentRenderer content="1234567890123456789" />);
    expect(screen.getByText("1234567890123456789")).toBeDefined();
  });
});
