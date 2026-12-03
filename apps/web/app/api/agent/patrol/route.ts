import { connection, NextResponse, type NextRequest } from "next/server";
import { agentApiGuard } from "../../../../lib/agent-api/guard";
import { assertNotDemoFromEnv } from "../../../../lib/demo-mode";
import { isMultiUserEnabled, runScheduledType3 } from "../../../../lib/workflow-runtime";

import { getOwnerAccountId } from "../../../../lib/agent-api/owner";

export async function POST(request: NextRequest) {
  await connection();
  const access = await agentApiGuard(request);
  if (access instanceof NextResponse) {
    return access;
  }
  try {
    assertNotDemoFromEnv(process.env);
  } catch {
    return NextResponse.json({ error: "demo 模式禁止写操作" }, { status: 403 });
  }
  if (access.accountId && isMultiUserEnabled() && access.accountId !== await getOwnerAccountId()) {
    return NextResponse.json({ error: "仅实例所有者可启动全量巡检" }, { status: 403 });
  }
  const result = await runScheduledType3({ force: true });
  return NextResponse.json(result);
}
