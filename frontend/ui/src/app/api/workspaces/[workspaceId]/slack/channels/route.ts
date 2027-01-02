import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest, NextResponse } from "next/server";
import { requireAuth, requireWorkspaceMembership } from "@/lib/auth-helpers";
import { prisma } from "@traceroot/core";
import { getClientForTeam, WebClient } from "@traceroot/slack";
import {
  isMissingScope,
  iterateSlackChannels,
  type SlackChannel,
} from "@/lib/server/slack-channels";

const FETCH_LIMIT = 5000;

async function listChannels(client: WebClient, types?: string): Promise<SlackChannel[]> {
  const out: SlackChannel[] = [];
  for await (const channel of iterateSlackChannels(client, types)) {
    out.push(channel);
    if (out.length >= FETCH_LIMIT) break;
  }
  return out;
}

async function handleGET(
  _req: NextRequest,
  { params }: { params: Promise<{ workspaceId: string }> },
) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const { workspaceId } = await params;
  const member = await requireWorkspaceMembership(auth.user.id, workspaceId, "ADMIN");
  if (member.error) return member.error;

  const integration = await prisma.slackIntegration.findUnique({
    where: { workspaceId },
    select: { teamId: true },
  });
  if (!integration) return NextResponse.json({ error: "not_connected" }, { status: 404 });

  const client = await getClientForTeam(integration.teamId);
  let channels: SlackChannel[];
  let hasPrivateChannelAccess = true;
  try {
    channels = await listChannels(client);
  } catch (err) {
    if (!isMissingScope(err)) throw err;
    hasPrivateChannelAccess = false;
    channels = await listChannels(client, "public_channel");
  }
  return NextResponse.json({ channels, hasPrivateChannelAccess });
}
export const GET = withImpersonationPolicy(handleGET);
