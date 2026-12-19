import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest, NextResponse } from "next/server";
import { getRequestSession } from "@/lib/request-session";
import { prisma, getStripeOrThrow } from "@traceroot/core";

async function handlePOST(req: NextRequest) {
  try {
    const session = await getRequestSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
    }
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return NextResponse.json({ error: "Body must be a JSON object" }, { status: 400 });
    }

    const { workspaceId } = rawBody as Record<string, unknown>;
    if (typeof workspaceId !== "string" || !workspaceId.trim()) {
      return NextResponse.json({ error: "workspaceId is required" }, { status: 400 });
    }

    const workspace = await prisma.workspace.findFirst({
      where: {
        id: workspaceId,
        members: { some: { userId: session.user.id, role: "ADMIN" } },
      },
    });
    if (!workspace?.billingCustomerId) {
      return NextResponse.json({ error: "No billing account" }, { status: 404 });
    }

    const stripe = getStripeOrThrow();

    const portalSession = await stripe.billingPortal.sessions.create({
      customer: workspace.billingCustomerId,
      return_url: `${process.env.BETTER_AUTH_URL}/workspaces/${workspaceId}/settings/billing`,
    });

    return NextResponse.json({ url: portalSession.url });
  } catch (error) {
    console.error("Portal error:", error);
    return NextResponse.json({ error: "Failed to create portal" }, { status: 500 });
  }
}
export const POST = withImpersonationPolicy(handlePOST);
