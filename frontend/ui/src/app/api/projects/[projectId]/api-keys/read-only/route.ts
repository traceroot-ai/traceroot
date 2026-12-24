import type { NextRequest } from "next/server";
import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { createProjectKey, type ProjectKeyRouteParams } from "../create-project-key";

export const POST = withImpersonationPolicy(
  (request: NextRequest, context: ProjectKeyRouteParams) =>
    createProjectKey(request, context, "read"),
);
