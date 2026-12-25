"use client";

import { useState, useEffect } from "react";
import { AccountLine } from "@/components/account-line";
import { Logo } from "@/components/Logo";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { StandaloneFrame } from "@/features/onboarding/components/standalone-frame";
import { useSwitchAccount } from "@/features/onboarding/use-switch-account";
import { getWorkspaces, createWorkspace } from "@/lib/api";

type Result = {
  terms?: { regular: number; due: number; percent: number; months: number; plan: string };
  attempt?: string;
  review?: string;
  url?: string;
  error?: string;
};
type Choice = { id: string; name: string; status: Result; admin: boolean };
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

async function request(workspaceId: string, action: string, extra = {}): Promise<Result> {
  try {
    const response = await fetch("/api/billing/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, workspaceId, ...extra }),
    });
    if (response.status === 401) window.location.replace("/auth/sign-up?callbackUrl=%2Fredeem");
    return await response.json();
  } catch {
    return { error: "Could not reach billing. Refresh to check for a pending checkout." };
  }
}

export function Redeem({ email }: { email: string }) {
  const { switching, switchAccount, error: accountError } = useSwitchAccount("/redeem");
  const [choices, setChoices] = useState<Choice[]>([]);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(true);
  const [review, setReview] = useState<Result>();
  const [error, setError] = useState("");
  const [create, setCreate] = useState(false);

  useEffect(() => {
    let active = true;
    async function load() {
      const workspaces = (await getWorkspaces()).filter((w) => !w.is_demo);
      if (!active) return;
      if (!workspaces.length) {
        window.location.replace("/onboarding?callbackUrl=%2Fredeem");
        return;
      }
      const options = await Promise.all(
        workspaces.map(async (w) => {
          const admin = w.role === "ADMIN";
          const duplicate = workspaces.some((other) => other.id !== w.id && other.name === w.name);
          return {
            id: w.id,
            admin,
            name: duplicate ? w.name + " · " + w.id : w.name,
            status: admin
              ? await request(w.id, "check")
              : { error: "Ask a workspace admin to redeem this offer." },
          };
        }),
      );
      if (!active) return;
      setChoices(options);
      const eligible = options.filter((o) => !o.status.error);
      if (eligible.length === 1) setSelected(eligible[0].id);
      setBusy(false);
    }
    load().catch(() => {
      if (active) {
        setError("Could not load workspaces. Refresh to retry.");
        setBusy(false);
      }
    });
    return () => {
      active = false;
    };
  }, []);
  const choice = choices.find((o) => o.id === selected);
  const offer = review ?? choice?.status;
  const terms = offer?.terms;

  async function submit(action: string, extra: object) {
    setBusy(true);
    setError("");
    const result = await request(selected, action, extra);
    if (result.url) {
      window.location.assign(result.url);
      return;
    }
    if (result.error) setError(result.error);
    else if (action === "release") {
      setReview(undefined);
      setChoices(choices.map((o) => (o.id === selected ? { ...o, status: {} } : o)));
    } else setReview(result);
    setBusy(false);
  }

  return (
    <StandaloneFrame>
      <main className="ph-no-capture w-full max-w-md space-y-6 text-sm">
        <header className="space-y-3 text-center [&_button]:min-h-9">
          <Logo size="md" />
          <h1 className="text-2xl font-semibold tracking-tight">
            {terms ? "Review your offer" : "Redeem a partner offer"}
          </h1>
          <AccountLine
            email={email}
            pending={switching || busy}
            onSwitchAccount={() => void switchAccount()}
          />
        </header>
        <section className="space-y-5 rounded-xl border bg-card p-5 shadow-sm sm:p-6">
          <div className="space-y-2">
            <label htmlFor="workspace" className="font-medium">
              Workspace
            </label>
            <select
              id="workspace"
              className="h-10 w-full rounded-md border bg-background px-3"
              value={selected}
              disabled={busy || switching}
              onChange={(e) => {
                setReview(undefined);
                setError("");
                setSelected(e.target.value);
              }}
            >
              <option value="">
                {busy && !choices.length ? "Checking workspaces…" : "Choose a workspace"}
              </option>
              {choices.map((o) => (
                <option key={o.id} value={o.id} disabled={!!o.status.error}>
                  {o.name}
                </option>
              ))}
            </select>
            {choices
              .filter((o) => o.status.error)
              .map((o) => (
                <p key={o.id} className="break-words text-xs text-muted-foreground">
                  <strong>{o.name}</strong> · {o.status.error}{" "}
                  {o.admin && (
                    <a className="underline" href={"/workspaces/" + o.id + "/settings/billing"}>
                      Manage billing
                    </a>
                  )}
                </p>
              ))}
          </div>
          {terms ? (
            <div className="space-y-4">
              <div className="space-y-2 rounded-md bg-muted p-4">
                <div className="flex justify-between gap-3">
                  <strong className="capitalize">{terms.plan}</strong>
                  <span>
                    {terms.percent}% off for {terms.months} months
                  </span>
                </div>
                <div className="flex justify-between border-t pt-3 text-base font-semibold">
                  <span>Due today</span>
                  <span>{usd.format(terms.due / 100)} USD</span>
                </div>
                <p>
                  {usd.format(terms.due / 100)} per month for the first {terms.months} months, then{" "}
                  {usd.format(terms.regular / 100)} per month from month {terms.months + 1}, plus
                  usage.
                </p>
              </div>
              <p className="text-xs leading-5 text-muted-foreground">
                Includes 150,000 events each month. Each extra block of 50,000 events costs $4 at
                list price. Percentage discounts also apply to event blocks. Chat and RCA each
                include 100 runs, then $10 per additional 100 runs. Hosted model usage, including
                detectors, costs 1.05× provider cost. The offer does not discount these separate
                usage charges.
              </p>
              <p>
                Payment method required even at $0. Completing checkout uses this offer and retires
                any paired code.
              </p>
              <Button
                className="h-10 w-full text-primary-ink transition-none"
                disabled={busy || switching}
                onClick={() =>
                  offer.attempt
                    ? submit("resume", { attempt: offer.attempt })
                    : submit("continue", { review: offer.review })
                }
              >
                {offer.attempt ? "Resume checkout" : "Continue to Checkout"}
              </Button>
              <Button
                className="h-10 w-full"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setError("");
                  if (offer.attempt) void submit("release", { attempt: offer.attempt });
                  else setReview(undefined);
                }}
              >
                {offer.attempt ? "Release checkout" : "Try another code"}
              </Button>
            </div>
          ) : (
            choice && (
              <form
                key={choice.id}
                className="space-y-4"
                autoComplete="off"
                onSubmit={(event) => {
                  event.preventDefault();
                  const input = event.currentTarget.elements.namedItem("offer") as HTMLInputElement;
                  const code = input.value;
                  input.value = "";
                  void submit("preview", { code });
                }}
              >
                <div className="space-y-2">
                  <label htmlFor="offer" className="font-medium">
                    Promo code
                  </label>
                  <Input
                    id="offer"
                    name="offer"
                    type="password"
                    autoComplete="off"
                    className="ph-no-capture ph-mask h-10"
                    required
                    maxLength={128}
                    placeholder="Enter your code"
                    disabled={busy || switching}
                  />
                  <p className="text-xs leading-5 text-muted-foreground">
                    Your code selects the plan. You can compare paired codes before starting
                    checkout.
                  </p>
                </div>
                <Button
                  className="h-10 w-full text-primary-ink transition-none"
                  disabled={busy || switching}
                >
                  Review offer
                </Button>
              </form>
            )
          )}
          {(error || accountError) && (
            <p role="alert" className="text-destructive">
              {error || accountError}
            </p>
          )}
        </section>
        {create ? (
          <form
            className="flex gap-2"
            onSubmit={async (event) => {
              event.preventDefault();
              const name = String(new FormData(event.currentTarget).get("name")).trim();
              if (!name) return;
              setBusy(true);
              try {
                await createWorkspace(name);
                window.location.replace("/redeem");
              } catch {
                setError("Could not create workspace. Try another name.");
                setBusy(false);
              }
            }}
          >
            <Input
              className="h-10"
              name="name"
              aria-label="Workspace name"
              placeholder="Workspace name"
              required
            />
            <Button className="h-10 text-primary-ink" disabled={busy}>
              Create
            </Button>
          </form>
        ) : (
          <Button
            className="h-10 w-full"
            variant="ghost"
            disabled={busy}
            onClick={() => setCreate(true)}
          >
            Create a workspace
          </Button>
        )}
      </main>
    </StandaloneFrame>
  );
}
