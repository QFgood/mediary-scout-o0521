export function isAniListRateLimit(error: unknown): boolean {
  return (error instanceof Object && "status" in error && error.status === 429) ||
    /\b429\b|频率受限|too many requests/i.test(error instanceof Error ? error.message : String(error));
}

export function isAniListTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" ||
    /timeout|timed out|超时|ETIMEDOUT/i.test(error.message));
}
