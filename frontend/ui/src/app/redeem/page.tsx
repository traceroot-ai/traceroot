import { redirect, notFound } from "next/navigation";
import { isBillingEnabled } from "@traceroot/core";
import { getRequestSession } from "@/lib/request-session";
import { Redeem } from "./redeem";

export default async function RedeemPage() {
  if (!isBillingEnabled()) notFound();
  const session = await getRequestSession();
  if (!session?.user.id) redirect("/auth/sign-up?callbackUrl=%2Fredeem");
  return <Redeem key={session.user.id} email={session.user.email} />;
}
