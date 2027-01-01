import { describe, expect, it } from "vitest";
import { redactSecrets } from "@traceroot/core/capture-policy";

import { generateApiKey } from "./api-keys";

describe("generateApiKey", () => {
  it("emits a key the read-side redactor masks", () => {
    const key = generateApiKey();
    expect(key).toMatch(/^tr-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(redactSecrets(key)).toBe("tr-[REDACTED]");
  });
});
