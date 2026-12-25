import { it, expect } from "vitest";
import { inventory, week } from "../inventory.ts";

const settings = {
  campaign: "test",
  prefix: "TEST",
  groups: 10,
  expiresAt: new Date("2027-01-15T23:59:59-08:00"),
  starter: "one",
  pro: "two",
};
it("keeps stable slots separate from random codes and singles independent", () => {
  const a = inventory(settings),
    b = inventory(settings);
  expect(a).toHaveLength(20);
  expect(a[0].slot).toBe(b[0].slot);
  expect(a[0].code).not.toBe(b[0].code);
  expect(new Set(a.map((r) => r.groupId)).size).toBe(10);
  expect(inventory({ ...settings, starter: undefined }).every((r) => r.groupId === null)).toBe(
    true,
  );
});
it("imports exactly ten complete pairs, preserving the original strings", () => {
  const codes = inventory(settings).map((r) => r.code);
  const input = Array.from({ length: 10 }, (_, i) => ({
    groupId: String(i + 1).padStart(2, "0"),
    starter: codes[i * 2],
    pro: codes[i * 2 + 1],
  }));
  expect(inventory(settings, input).map((r) => r.code)).toEqual(codes);
  expect(() => inventory(settings, input.slice(1))).toThrow();
  expect(() => inventory(settings, input.concat(input))).toThrow();
  expect(() =>
    inventory(
      settings,
      input.map((x) => ({ ...x, pro: x.starter })),
    ),
  ).toThrow();
});
it("uses a half-open UTC week", () => {
  expect(week("2027-01-01").lt).toEqual(week("2027-01-08").gte);
  expect(() => week("2027-02-29")).toThrow();
});
