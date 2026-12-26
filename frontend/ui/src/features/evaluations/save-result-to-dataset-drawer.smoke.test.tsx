// @vitest-environment jsdom
/**
 * The result→dataset drawer: one RESULT saved back into a dataset three ways
 * (update its source case / save a new case / duplicate as a variant). These mounts
 * assert the two product invariants the UI must uphold alongside the backend:
 *  - a candidate's output NEVER becomes the expected answer unless the reviewer
 *    explicitly opts in (the toggle, off by default); and
 *  - "update" derives its dataset from the result (no picker), while "save/duplicate"
 *    require an explicit target dataset.
 * It also surfaces the backend's actionable 409 (circular save) verbatim.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@/components/ui/toast";

// Radix Select portals + is flaky in jsdom; mock to a native <select> (the pattern
// used by save-test-case-drawer.smoke.test.tsx) so the dataset picker is drivable.
vi.mock("@/components/ui/select", () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value: string;
    onValueChange: (v: string) => void;
    children: React.ReactNode;
  }) => (
    <select aria-label="Dataset" value={value} onChange={(e) => onValueChange(e.target.value)}>
      <option value="" />
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => (
    <option value={value}>{children}</option>
  ),
  SelectEmpty: ({ children }: { children: React.ReactNode }) => (
    <option disabled>{children}</option>
  ),
}));

import {
  SaveResultToDatasetDrawer,
  type ResultDatasetAction,
} from "./components/save-result-to-dataset-drawer";

const RESULT = {
  id: "res1",
  input: "Produce a report about Q2 performance",
  expectedOutput: null as string | null,
  candidateOutput: "Q2 revenue grew 12% QoQ.",
  testCaseId: "case-1",
};

function stubFetch(postResponse?: { ok: boolean; status: number; body: unknown }) {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const r = postResponse ?? {
        ok: true,
        status: 201,
        body: { dataset_id: "ds1", version_id: "v2", version_number: 2, test_case_id: "case-1" },
      };
      return { ok: r.ok, status: r.status, json: async () => r.body } as Response;
    }
    // useDatasets list.
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          { id: "ds1", name: "Billing routing", caseCount: 2, versionCount: 1 },
          { id: "ds2", name: "Report quality", caseCount: 5, versionCount: 3 },
        ],
        meta: { page: 0, limit: 200, total: 2 },
      }),
    } as Response;
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

function mount(
  action: ResultDatasetAction,
  onOpenChange = () => {},
  result: typeof RESULT = RESULT,
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (r: typeof RESULT) => (
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <SaveResultToDatasetDrawer
          projectId="p1"
          open
          onOpenChange={onOpenChange}
          action={action}
          result={r}
          sourceDatasetId="ds1"
          sourceDatasetName="Billing routing"
        />
      </ToastProvider>
    </QueryClientProvider>
  );
  const utils = render(tree(result));
  // Hands the open drawer another result, as the case panel does while it stays open.
  return { ...utils, handOver: (next: typeof RESULT) => utils.rerender(tree(next)) };
}

async function lastPost(fetchMock: ReturnType<typeof stubFetch>) {
  const call = fetchMock.mock.calls.find(
    (c) => (c[1] as RequestInit | undefined)?.method === "POST",
  );
  return {
    url: call?.[0] as string,
    body: JSON.parse((call?.[1] as RequestInit).body as string),
  };
}

afterEach(() => cleanup());
beforeEach(() => {
  stubFetch();
});

describe("SaveResultToDatasetDrawer", () => {
  it("update derives the dataset from the result — no dataset picker, source case shown", () => {
    mount("update_existing_case");
    expect(screen.getByText("Update source case")).toBeDefined();
    // The source case is stated, and there is NO dataset chooser for update.
    expect(screen.getByText("Billing routing")).toBeDefined();
    expect(screen.getByText("case-1")).toBeDefined();
    expect(screen.queryByLabelText("Dataset")).toBeNull();
  });

  it("save-new requires a target dataset picker", () => {
    mount("save_new_case");
    expect(screen.getByText("Save as a new case")).toBeDefined();
    expect(screen.getByLabelText("Dataset")).toBeDefined();
  });

  it("save-new opens with no dataset picked, and Save stays off until one is chosen", async () => {
    mount("save_new_case");
    // Wait for the datasets list, so Save is off for the missing pick, not the loading list.
    await screen.findByRole("option", { name: "Report quality" });
    const picker = screen.getByLabelText("Dataset") as HTMLSelectElement;
    const save = screen.getByRole("button", { name: "Save" });
    expect(picker.value).toBe("");
    expect(save.hasAttribute("disabled")).toBe(true);

    fireEvent.change(picker, { target: { value: "ds2" } });
    expect(save.hasAttribute("disabled")).toBe(false);
  });

  it("duplicate starts from the source dataset", async () => {
    mount("duplicate_as_variant");
    await screen.findByRole("option", { name: "Report quality" });
    expect((screen.getByLabelText("Dataset") as HTMLSelectElement).value).toBe("ds1");
    expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(false);
  });

  it("disables Save until a field is edited or dataset changes", () => {
    mount("update_existing_case");
    const save = screen.getByRole("button", { name: "Save" });
    expect(save.hasAttribute("disabled")).toBe(true);

    const input = screen.getByLabelText("Input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "A different question" } });
    expect(save.hasAttribute("disabled")).toBe(false);

    fireEvent.change(input, { target: { value: RESULT.input } });
    expect(save.hasAttribute("disabled")).toBe(true);

    // Toggling the candidate switch enables Save
    fireEvent.click(screen.getByRole("switch"));
    expect(save.hasAttribute("disabled")).toBe(false);
  });

  it("treats a whitespace-only input edit as a real change — the case id hashes exact bytes", () => {
    mount("update_existing_case");
    const save = screen.getByRole("button", { name: "Save" });
    expect(save.hasAttribute("disabled")).toBe(true);

    // `input` is POSTed verbatim and `stableCaseId` hashes its exact bytes, so trailing
    // whitespace republishes a genuinely different case — Save must not gate it away.
    const input = screen.getByLabelText("Input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: `${RESULT.input} ` } });
    expect(save.hasAttribute("disabled")).toBe(false);
  });

  it("keeps Save disabled on open when expected is structured JSON that pretty-prints", () => {
    mount("update_existing_case", () => {}, {
      ...RESULT,
      expectedOutput: '{"summary":"ok"}',
    });
    const save = screen.getByRole("button", { name: "Save" });
    expect(save.hasAttribute("disabled")).toBe(true);

    const expected = screen.getByLabelText("Expected answer") as HTMLTextAreaElement;
    fireEvent.change(expected, { target: { value: '{"summary":"updated"}' } });
    expect(save.hasAttribute("disabled")).toBe(false);
  });

  it("preserves the distinction between null and empty candidate output", () => {
    mount("update_existing_case", () => {}, {
      ...RESULT,
      expectedOutput: null,
      candidateOutput: "",
    });
    const save = screen.getByRole("button", { name: "Save" });
    expect(save.hasAttribute("disabled")).toBe(true);

    // Toggling candidate switch when candidate is "" but expected was null is a real change.
    fireEvent.click(screen.getByRole("switch"));
    expect(save.hasAttribute("disabled")).toBe(false);
  });

  it("never copies the candidate output into expected unless explicitly toggled on", async () => {
    const fetchMock = stubFetch();
    mount("update_existing_case");
    // Type a real reference answer; the candidate output is a DIFFERENT string.
    const expected = screen.getByLabelText("Expected answer") as HTMLTextAreaElement;
    fireEvent.change(expected, { target: { value: "A concise Q2 summary." } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some((c) => (c[1] as RequestInit)?.method === "POST")).toBe(true),
    );
    const { url, body } = await lastPost(fetchMock);
    expect(url).toBe("/api/projects/p1/evaluations/results/res1/dataset-case");
    expect(body.action).toBe("update_existing_case");
    expect(body.use_candidate_as_expected).toBe(false);
    expect(body.expected).toBe("A concise Q2 summary.");
    // The candidate's own text must not leak into `expected`.
    expect(body.expected).not.toBe(RESULT.candidateOutput);
  });

  describe("sends only what was edited", () => {
    const STRUCTURED = {
      ...RESULT,
      input: '{"question":"refund?","lang":"en"}',
      expectedOutput: null as string | null,
    };
    const saved = async (
      action: ResultDatasetAction,
      result: typeof RESULT,
      edit: () => void = () => {},
    ) => {
      const fetchMock = stubFetch();
      mount(action, () => {}, result);
      const saveButton = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
      edit();
      await waitFor(() => expect(saveButton.disabled).toBe(false));
      fireEvent.click(saveButton);
      await waitFor(() =>
        expect(fetchMock.mock.calls.some((c) => (c[1] as RequestInit)?.method === "POST")).toBe(
          true,
        ),
      );
      const { body } = await lastPost(fetchMock);
      cleanup();
      return body;
    };
    const type = (label: string, value: string) => () =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });

    it("leaves an update's other fields out, so the case keeps them as they are now", async () => {
      const input = await saved("update_existing_case", STRUCTURED, type("Input", "refund now?"));
      expect(input).toMatchObject({ input: "refund now?" });
      expect(input).not.toHaveProperty("expected");
      const expected = await saved(
        "update_existing_case",
        STRUCTURED,
        type("Expected answer", "Yes"),
      );
      expect(expected).toMatchObject({ expected: "Yes" });
      expect(expected).not.toHaveProperty("input");
    });

    it("gives a variant the recorded expected answer, and none when there is none", async () => {
      const none = await saved("duplicate_as_variant", STRUCTURED);
      expect(none).not.toHaveProperty("input");
      expect(none.expected).toBeNull();
      // As recorded, not as the field pretty-prints it.
      const recorded = { ...STRUCTURED, expectedOutput: '{"route":"billing"}' };
      expect((await saved("duplicate_as_variant", recorded)).expected).toBe('{"route":"billing"}');
      const empty = { ...STRUCTURED, expectedOutput: "" };
      expect((await saved("duplicate_as_variant", empty)).expected).toBe("");
    });

    it("sends an edit to text that reads as a number, though the number stays the same", async () => {
      // A result holds a string as it is, so "123" may be the string its case stored.
      const scalar = { ...RESULT, input: "123", expectedOutput: "1.0" };
      const input = await saved("duplicate_as_variant", scalar, type("Input", "123 "));
      expect(input.input).toBe("123 ");
      const expected = await saved("duplicate_as_variant", scalar, type("Expected answer", "1.00"));
      expect(expected.expected).toBe("1.00");
      expect((await saved("update_existing_case", scalar, type("Input", "123 "))).input).toBe(
        "123 ",
      );
      // Unedited, it's left out, so the case's own value is copied.
      expect(await saved("duplicate_as_variant", scalar)).not.toHaveProperty("input");
    });

    it("lets an update take a candidate output that reads as the same number", async () => {
      const flip = () => fireEvent.click(screen.getByRole("switch"));
      const result = { ...RESULT, expectedOutput: "1.0", candidateOutput: "1.00" };
      expect((await saved("update_existing_case", result, flip)).use_candidate_as_expected).toBe(
        true,
      );
      // The same text, or the same object laid out differently, is still no change.
      for (const [expectedOutput, candidateOutput] of [
        ["1.0", "1.0"],
        ['{"a":1}', '{ "a": 1 }'],
      ]) {
        mount("update_existing_case", () => {}, { ...RESULT, expectedOutput, candidateOutput });
        flip();
        const saveButton = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
        expect(saveButton.disabled).toBe(true);
        cleanup();
      }
    });

    it("sends none for an expected answer that was cleared", async () => {
      const result = { ...STRUCTURED, expectedOutput: "Yes" };
      const clear = type("Expected answer", "");
      expect((await saved("update_existing_case", result, clear)).expected).toBeNull();
      expect((await saved("duplicate_as_variant", result, clear)).expected).toBeNull();
    });

    it("treats clicking into a field and out, with nothing typed, as no edit", async () => {
      const clickThrough = (label: string) => {
        const field = screen.getByLabelText(label) as HTMLTextAreaElement;
        act(() => field.focus());
        act(() => field.blur());
      };
      const both = () => {
        clickThrough("Input");
        clickThrough("Expected answer");
      };
      for (const text of ["hello\n", "42\n"]) {
        const result = { ...RESULT, input: text, expectedOutput: text };
        mount("update_existing_case", () => {}, result);
        both();
        expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(
          true,
        );
        cleanup();
        const body = await saved("duplicate_as_variant", result, both);
        expect(body).not.toHaveProperty("input");
        expect(body.expected).toBe(text);
      }
    });

    it("keeps what was typed into the expected answer when the candidate goes on and off", async () => {
      const body = await saved("duplicate_as_variant", { ...RESULT, expectedOutput: "123" }, () => {
        type("Expected answer", "[1,2]")();
        fireEvent.click(screen.getByRole("switch"));
        fireEvent.click(screen.getByRole("switch"));
        expect((screen.getByLabelText("Expected answer") as HTMLTextAreaElement).value).toBe(
          "[1,2]",
        );
      });
      expect(body.expected).toBe("[1,2]");
    });

    it("opens JSON wrapped in a BOM or no-break space as it was recorded", async () => {
      for (const text of ['\uFEFF{"a":1}', "\u00A0[1]"]) {
        const result = { ...RESULT, input: text, expectedOutput: text };
        mount("update_existing_case", () => {}, result);
        expect((screen.getByLabelText("Input") as HTMLTextAreaElement).value).toBe(text);
        expect((screen.getByLabelText("Expected answer") as HTMLTextAreaElement).value).toBe(text);
        expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(
          true,
        );
        cleanup();
        const body = await saved("duplicate_as_variant", result);
        expect(body).not.toHaveProperty("input");
        expect(body.expected).toBe(text);
      }
    });
  });

  it("lays out the JSON of another result handed to the open drawer", async () => {
    const fetchMock = stubFetch();
    const { handOver } = mount("duplicate_as_variant", () => {}, {
      ...RESULT,
      input: '{"a":1}',
      expectedOutput: '{"x":1}',
    });
    const field = (label: string) => (screen.getByLabelText(label) as HTMLTextAreaElement).value;
    expect(field("Input")).toBe('{\n  "a": 1\n}');

    handOver({ ...RESULT, id: "res2", input: '{"b":2}', expectedOutput: '{"y":2}' });
    expect(field("Input")).toBe('{\n  "b": 2\n}');
    expect(field("Expected answer")).toBe('{\n  "y": 2\n}');

    // The layout is still no edit: the input is left out and the expected sent as recorded.
    const saveButton = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    await waitFor(() => expect(saveButton.disabled).toBe(false));
    fireEvent.click(saveButton);
    await waitFor(() =>
      expect(fetchMock.mock.calls.some((c) => (c[1] as RequestInit)?.method === "POST")).toBe(true),
    );
    const { url, body } = await lastPost(fetchMock);
    expect(url).toBe("/api/projects/p1/evaluations/results/res2/dataset-case");
    expect(body).not.toHaveProperty("input");
    expect(body.expected).toBe('{"y":2}');
  });

  it("promotes the candidate to expected ONLY through the explicit flag", async () => {
    const fetchMock = stubFetch();
    mount("update_existing_case");
    // Flipping the toggle hides the free-text field and shows the candidate output.
    fireEvent.click(screen.getByRole("switch"));
    expect(screen.getByText(RESULT.candidateOutput)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some((c) => (c[1] as RequestInit)?.method === "POST")).toBe(true),
    );
    const { body } = await lastPost(fetchMock);
    expect(body.use_candidate_as_expected).toBe(true);
    // `expected` is NOT sent — the server derives it from the candidate under the flag.
    expect(body.expected).toBeUndefined();
  });

  it("surfaces the backend's actionable circular-save conflict verbatim when the source dataset is picked", async () => {
    const fetchMock = stubFetch({
      ok: false,
      status: 409,
      body: { error: "This result already came from this case — use update instead." },
    });
    mount("save_new_case");
    // ds1 is the source dataset; saving a new case that recreates the source is what
    // the backend rejects. It stays on offer, since only the server knows whether the
    // source case is still in the dataset's latest version.
    await screen.findByRole("option", { name: "Billing routing" });
    fireEvent.change(screen.getByLabelText("Dataset"), { target: { value: "ds1" } });
    const saveBtn = screen.getByRole("button", { name: /^Save$/i }) as HTMLButtonElement;
    await waitFor(() => expect(saveBtn.disabled).toBe(false));
    fireEvent.click(saveBtn);

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toMatch(/use update instead/i),
    );
    expect(fetchMock).toHaveBeenCalled();
  });
});
