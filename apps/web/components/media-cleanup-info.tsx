import type { ReleaseStatus, mediaCleanupSchedule } from "@media-track/workflow";

export const releaseStatusLabels: Record<ReleaseStatus, string> = {
  upcoming: "未上映 / 预约中", airing: "连载中", completed: "已完结", unknown: "播出状态待确认",
};

const dateFormat = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
});

export function MediaCleanupInfo({ schedule }: { schedule: ReturnType<typeof mediaCleanupSchedule> }) {
  if (!schedule.completedAt) return <p className="panel-note">预计清理：未完整获取，暂不计算</p>;
  const { completedAt, scheduledCleanupAt, cleanupRemainingDays } = schedule;
  return (
    <div className="panel-note">
      <p>完整获取时间：<time dateTime={completedAt}>{dateFormat.format(new Date(completedAt))}</time></p>
      <p>{scheduledCleanupAt
        ? <>预计清理日期：<time dateTime={scheduledCleanupAt}>{dateFormat.format(new Date(scheduledCleanupAt))}</time>（剩余 {cleanupRemainingDays} 天）</>
        : "预计清理：自动清理已关闭"}</p>
    </div>
  );
}
