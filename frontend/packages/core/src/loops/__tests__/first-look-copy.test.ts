import { describe, expect, it } from "vitest";
import { FIRST_LOOK_COPY, LOOPS_CREATE_COMMAND } from "../first-look-copy";

describe("First look email copy", () => {
  const { subject, opening, greeting, more } = FIRST_LOOK_COPY.email;

  it.each(["findings", "neutral"] as const)(
    "introduces the %s scan without a verdict",
    (variant) => {
      expect(subject[variant]).toBe(
        "TraceRoot helps your agent self-improve: here's our first scan",
      );
      expect(opening[variant]("R&D")).toBe(
        "TraceRoot is a self-improving layer for your agent. When your first runs arrived in R&D, a Loop called First look scanned them automatically. This first scan is complimentary from TraceRoot.",
      );
    },
  );

  it("qualifies a healthy result with what the scan checked", () => {
    expect(subject.healthy).toBe("TraceRoot's first scan: your agent looks healthy");
    expect(opening.healthy("Atlas")).toBe(
      "TraceRoot is a self-improving layer for your agent. When your first runs arrived in Atlas, a Loop called First look scanned them automatically. This first scan is complimentary from TraceRoot. It checked your tracing setup, cost, speed, noise and errors, and found nothing worth fixing yet.",
    );
  });

  it("points readers to CLI setup help and the web app", () => {
    const { closing, setUpLoopLink } = FIRST_LOOK_COPY.email;
    expect(`${closing.before}${closing.command}${closing.after}\n${setUpLoopLink}`).toBe(
      "First look is auto-triggered and runs only once. For Loop setup instructions, run npx -y traceroot-cli@latest loops create --help in your terminal. You can also use the web app:\nSet up a Loop",
    );
    expect(LOOPS_CREATE_COMMAND).toBe("npx -y traceroot-cli@latest loops create --help");
  });

  it("greets the reader by name when available", () => {
    expect(greeting("Lin")).toBe("Hi Lin,");
    expect(greeting(null)).toBe("Hi,");
    expect(greeting("")).toBe("Hi,");
  });

  it("counts the findings left out of the email", () => {
    expect(more(1)).toBe("+1 more in TraceRoot.");
    expect(more(3)).toBe("+3 more in TraceRoot.");
  });
});
