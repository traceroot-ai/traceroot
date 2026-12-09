import { describe, expect, it } from "vitest";
import { digestEmails, updateDigestEmails } from "../lib/detectors.ts";

const email = "creator@example.com";
const oncall = "oncall@example.com";
const initial = { emailAddresses: [], autoRecipientMemberId: "member", autoRecipientEmail: email };

describe("digest emails", () => {
  it("keeps a retained default automatic and allows a removed address to be added explicitly", () => {
    const added = { ...initial, ...updateDigestEmails(initial, [email, oncall]) };
    expect(digestEmails(added)).toEqual([email, oncall]);
    expect(digestEmails({ ...added, autoRecipientMemberId: null })).toEqual([oncall]);
    const removed = { ...added, ...updateDigestEmails(added, [oncall]) };
    const restored = { ...removed, ...updateDigestEmails(removed, [oncall, email]) };
    expect(restored).toEqual({
      emailAddresses: [oncall, email],
      autoRecipientMemberId: null,
      autoRecipientEmail: null,
    });
  });

  it("preserves an existing explicit copy of the creator's address with no duplicate delivery", () => {
    const explicit = email.toUpperCase();
    const overlap = { ...initial, emailAddresses: [explicit] };
    expect(digestEmails(overlap)).toEqual([explicit]);
    const edited = { ...overlap, ...updateDigestEmails(overlap, [explicit, oncall]) };
    expect(digestEmails({ ...edited, autoRecipientMemberId: null })).toEqual([explicit, oncall]);
  });
});
