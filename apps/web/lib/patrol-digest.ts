import { summarizePatrolAcquisitions, type NotificationEvent } from "@media-track/workflow";

export type PatrolCleanup = { titles: string[]; days: number };

export async function finishPatrol(input: {
  collect: () => Promise<Map<string, NotificationEvent[]>>;
  cleanup: () => Promise<Map<string, PatrolCleanup>>;
  publish: (accountId: string, body: string, parent?: NotificationEvent) => Promise<void>;
}): Promise<void> {
  // Collect before cleanup, which can delete the underlying workflow rows.
  const acquisitions = await input.collect();
  const cleaned = await input.cleanup();
  for (const accountId of new Set([...acquisitions.keys(), ...cleaned.keys()])) {
    const notifications = acquisitions.get(accountId) ?? [];
    const acquired = summarizePatrolAcquisitions(notifications);
    const cleanup = cleaned.get(accountId);
    const lines = [
      acquired && `新增/补齐：\n${acquired}`,
      cleanup?.titles.length && `满${cleanup.days}天已清理：${cleanup.titles.join("、")}（已释放网盘并归档记录）`,
    ].filter(Boolean);
    if (!lines.length) continue;
    await input.publish(accountId, lines.join("\n\n"), notifications[0]);
  }
}
