import type { NextRequest } from "next/server";
import { readLibrary } from "../../../../../lib/agent-api/library-read";

export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return readLibrary(request, (await context.params).id);
}
