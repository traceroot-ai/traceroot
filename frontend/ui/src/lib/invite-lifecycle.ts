import type { Invite, User } from "@prisma/client";

export function pendingInvitesWhere(now = new Date()) {
  return { status: "PENDING" as const, expireTime: { gt: now } };
}

export function inviteStatus(invite: Pick<Invite, "status" | "expireTime">, now = new Date()) {
  return invite.status === "PENDING" && invite.expireTime <= now ? "EXPIRED" : invite.status;
}

export function serializeInvite(
  invite: Invite & { invitedBy: Pick<User, "id" | "email" | "name"> | null },
  now = new Date(),
) {
  return {
    id: invite.id,
    email: invite.email,
    role: invite.role,
    invited_by: invite.invitedBy
      ? { id: invite.invitedBy.id, email: invite.invitedBy.email, name: invite.invitedBy.name }
      : null,
    create_time: invite.createTime,
    expire_time: invite.expireTime,
    status: inviteStatus(invite, now),
    resolved_by_user_id: invite.resolvedByUserId,
    resolved_time: invite.resolvedTime,
  };
}
