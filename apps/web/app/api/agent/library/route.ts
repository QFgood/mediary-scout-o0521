import type { NextRequest } from "next/server";
import { readLibrary } from "../../../../lib/agent-api/library-read";

export async function GET(request: NextRequest) {
  return readLibrary(request);
}
