import { connection, NextResponse, type NextRequest } from "next/server";
import { agentApiGuard } from "../../../../lib/agent-api/guard";
import { readAgentConfig, writeAgentConfig, type AgentConfigWriteInput } from "../../../../lib/agent-api/config-io";
import { assertNotDemoFromEnv } from "../../../../lib/demo-mode";
import { createNtfyChannel, resolveNtfyConfig } from "@media-track/workflow";
import { getAccountScopedSettings, isMultiUserEnabled } from "../../../../lib/workflow-runtime";
import { getOwnerAccountId } from "../../../../lib/agent-api/owner";

export async function GET(request: NextRequest) {
  await connection();
  const access = await agentApiGuard(request);
  if (access instanceof NextResponse) {
    return access;
  }
  const accountId = access.accountId ?? await getOwnerAccountId();
  const config = await readAgentConfig(accountId);
  return NextResponse.json(config);
}

export async function PUT(request: NextRequest) {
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

  let body: AgentConfigWriteInput;
  try {
    body = (await request.json()) as AgentConfigWriteInput;
  } catch {
    return NextResponse.json({ error: "请求体必须是 JSON" }, { status: 400 });
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "请求体必须是 JSON 对象" }, { status: 400 });
  }
  if (body.dailySweepTime !== undefined && access.accountId &&
      isMultiUserEnabled() && access.accountId !== await getOwnerAccountId()) {
    return NextResponse.json({ error: "仅实例所有者可修改全局巡检时间" }, { status: 403 });
  }
  const accountId = access.accountId ?? await getOwnerAccountId();
  const result = await writeAgentConfig(accountId, body);
  if (!result.ok) {
    return NextResponse.json({ error: result.message, field: result.field }, { status: 400 });
  }
  const config = await readAgentConfig(accountId);
  return NextResponse.json({ updated: result.updated, config });
}

export async function POST(request: NextRequest) {
  await connection();
  const access = await agentApiGuard(request);
  if (access instanceof NextResponse) return access;
  try {
    assertNotDemoFromEnv(process.env);
  } catch {
    return NextResponse.json({ error: "demo 模式禁止写操作" }, { status: 403 });
  }
  const accountId = access.accountId ?? await getOwnerAccountId();
  const config = await resolveNtfyConfig(getAccountScopedSettings(accountId));
  if (!config) return NextResponse.json({ error: "请先配置 ntfy 渠道" }, { status: 400 });
  try {
    await createNtfyChannel(config).send({ title: "巡影 ntfy 测试", text: "巡影通知渠道已连接。" });
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: "ntfy 推送失败" }, { status: 502 });
  }
}
