// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { readRuntimeConfig } from "@/lib/runtime-config";
import { RuntimeConfigProvider, useRuntimeConfig } from "./runtime-config-provider";

it("renders the request's API base independently of the browser document", () => {
  function Endpoint() {
    return <span>{useRuntimeConfig().apiUrl}</span>;
  }
  const config = { ...readRuntimeConfig(), apiUrl: "https://split.example.com/api/v1" };
  expect(
    renderToStaticMarkup(
      <RuntimeConfigProvider value={config}>
        <Endpoint />
      </RuntimeConfigProvider>,
    ),
  ).toBe("<span>https://split.example.com/api/v1</span>");
});
