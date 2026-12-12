import { connection } from "next/server";
import { getCurrentAccountId } from "../../../lib/workflow-runtime";
import { getMetadataHealth } from "../../../lib/metadata-health";
export async function GET(request: Request) {
  await connection();
  const services = await getMetadataHealth(await getCurrentAccountId(), new URL(request.url).searchParams.get("refresh") === "1");
  return Response.json({ services }, { headers: { "Cache-Control": "no-store" } });
}
