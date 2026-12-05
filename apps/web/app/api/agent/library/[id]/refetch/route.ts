import { connection, type NextRequest } from "next/server";
import { handleLibraryAction } from "../../../../../../lib/agent-api/library-route";

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  await connection();
  const { id } = await context.params;
  return handleLibraryAction(request, id, "refetch");
}
