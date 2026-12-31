import { describe, expect, it } from "vitest";
import { canonicalTimeZone, isValidTimeZone, tzOffsetMinutes } from "../lib/timezone.ts";

describe("timezone helpers", () => {
  it("accepts IANA names and rejects anything else", () => {
    expect(isValidTimeZone("Europe/Berlin")).toBe(true);
    expect(isValidTimeZone("Mars/Olympus")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
    expect(isValidTimeZone(42)).toBe(false);
  });

  it("canonicalises the spelling and returns null for a non-zone", () => {
    expect(canonicalTimeZone("europe/berlin")).toBe("Europe/Berlin");
    expect(canonicalTimeZone("UTC")).toBe("UTC");
    expect(canonicalTimeZone("nope")).toBeNull();
  });

  it("maps legacy IANA aliases to modern names accepted by Postgres without tzdata-legacy", () => {
    const cases: Array<[string, string]> = [
      ["Africa/Asmara", "Africa/Asmara"],
      ["Africa/Asmera", "Africa/Asmara"],
      ["America/Buenos_Aires", "America/Argentina/Buenos_Aires"],
      ["America/Catamarca", "America/Argentina/Catamarca"],
      ["America/Cordoba", "America/Argentina/Cordoba"],
      ["America/Godthab", "America/Nuuk"],
      ["America/Indianapolis", "America/Indiana/Indianapolis"],
      ["America/Jujuy", "America/Argentina/Jujuy"],
      ["America/Louisville", "America/Kentucky/Louisville"],
      ["America/Mendoza", "America/Argentina/Mendoza"],
      ["Asia/Calcutta", "Asia/Kolkata"],
      ["asia/calcutta", "Asia/Kolkata"],
      ["Asia/Katmandu", "Asia/Kathmandu"],
      ["Asia/Rangoon", "Asia/Yangon"],
      ["Asia/Saigon", "Asia/Ho_Chi_Minh"],
      ["Atlantic/Faeroe", "Atlantic/Faroe"],
      ["Europe/Kiev", "Europe/Kyiv"],
      ["Pacific/Enderbury", "Pacific/Kanton"],
      ["Pacific/Ponape", "Pacific/Pohnpei"],
      ["Pacific/Truk", "Pacific/Chuuk"],
      ["US/Eastern", "America/New_York"],
      ["US/Pacific", "America/Los_Angeles"],
    ];
    for (const [input, expected] of cases) {
      expect(canonicalTimeZone(input)).toBe(expected);
    }
  });

  it("reads the offset in force at the instant, east positive", () => {
    expect(tzOffsetMinutes(new Date("2026-01-15T12:00:00Z"), "Europe/Berlin")).toBe(60);
    expect(tzOffsetMinutes(new Date("2026-07-15T12:00:00Z"), "Europe/Berlin")).toBe(120);
    expect(tzOffsetMinutes(new Date("2026-07-15T12:00:00Z"), "America/New_York")).toBe(-240);
    expect(tzOffsetMinutes(new Date("2026-07-15T12:00:00Z"), "Asia/Kolkata")).toBe(330);
  });
});
