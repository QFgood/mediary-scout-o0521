import type { ModelMessage, StopCondition, ToolSet } from "ai";
import { shouldStopForRepetition, type ToolStepSignature } from "./repetition-stop.js";

/**
 * Harness guards for the agent loop. The old `stepCountIs(40)` hard-kill was the
 * wrong primitive (killed legit long tasks like the 6-season 一人之下, missed tight
 * loops). We replace it with: a higher step ceiling (60), a cheap OpenHands-style
 * repetition stop, and a calm reflection nudge in the last 10 steps that tells the
 * agent to wrap up + clean staging rather than leave a half-done mess.
 * See the 2026-06-16 design spec.
 */

/** Raised from 40 — a multi-season show needs the headroom; cost/runaway is bounded by this + the repetition stop. */
export const DEFAULT_MAX_STEPS = 60;

/** How many steps before the cap the reflection reminder kicks in. */
export const REMIND_WITHIN_STEPS = 10;

/** Calm wrap-up nudge (R3: must NOT scare the agent into dropping still-gettable episodes). */
export const STEP_50_REMINDER =
  "【进度提醒】步数接近上限，正常收尾：停止搜索和转存。归位并标记已核实的文件（剧集 moveToSeason，电影 flattenMovie），核对后仅清理独立 staging（discardStaging），完成必要的换源报告后 finish。剩余缺集留待巡检。";

/** Default SOFT-warning threshold, used only as a fallback when the hard budget is
 *  unknown (storage without apiCallBudget). In production the threshold is DERIVED
 *  from the configured hard limit via budgetSoftThreshold so the two never drift
 *  (default hard 300 → soft 240, matching the拍板 design). */
export const BUDGET_SOFT_REMIND_AT = 240;

/** Headroom (in 115 calls) reserved between the SOFT warning and the HARD limit, so
 *  the agent's own wrap-up (markObtained / discardStaging — themselves a few 115
 *  calls) still fits before the hard stop. Default hard 300 − 60 = soft 240. */
export const BUDGET_SOFT_HEADROOM = 60;

/** Derive the SOFT-warning threshold from the configured HARD budget so they stay
 *  consistent even when MEDIA_TRACK_115_MAX_API_CALLS overrides the limit. */
export function budgetSoftThreshold(hardBudget: number): number {
  return Math.max(1, hardBudget - BUDGET_SOFT_HEADROOM);
}

/** Calm wrap-up nudge for the 115 call budget — mirrors STEP_50_REMINDER's tone.
 *  No hardcoded numbers: the threshold is configurable, so the text stays generic. */
export const BUDGET_REMINDER =
  "【网盘调用提醒】115 接口接近预算上限。正常收尾：停止搜索及转存（含 transferSubtitle），保留额只供归位、markObtained、必要的清理及换源报告。剧集核对后才 discardStaging，电影只需 flattenMovie；然后 finish。被预算护栏拒绝时不要换源再试。";

/** The step-cap reminder as a pure nudge (text or null) — within the last
 *  `within` steps before the cap. Composable with other nudges in prepareStep. */
export function stepReflectionNudge(
  stepNumber: number,
  maxSteps: number,
  within: number = REMIND_WITHIN_STEPS,
): string | null {
  return stepNumber >= maxSteps - within ? STEP_50_REMINDER : null;
}

/** The 115 call-budget reminder as a pure nudge (text or null) — at/after the soft
 *  threshold. `spent` undefined (storage without apiCallCount, e.g. fakes) → null. */
export function budgetReflectionNudge(
  spent: number | undefined,
  softAt: number = BUDGET_SOFT_REMIND_AT,
): string | null {
  return typeof spent === "number" && spent >= softAt ? BUDGET_REMINDER : null;
}

// Minimal structural view of an AI-SDK StepResult — only the fields we read.
interface StepLike {
  toolCalls?: ReadonlyArray<{ toolName: string; input: unknown; toolCallId?: string }>;
  toolResults?: ReadonlyArray<{ output: unknown; toolName?: string; toolCallId?: string }>;
}

/** Normalize one loop step into a comparable signature (ids/timestamps excluded — input+output only). */
export function toStepSignature(step: StepLike): ToolStepSignature {
  const calls = step.toolCalls ?? [];
  const results = step.toolResults ?? [];
  return {
    tool: calls.map((c) => c.toolName).join("+"),
    args: JSON.stringify(calls.map((c) => c.input)),
    result: JSON.stringify(results.map((r) => r.output)),
  };
}

/** A StopCondition (for `generateText({ stopWhen })`) that fires on repetition/ping-pong. */
export function buildRepetitionStop<TOOLS extends ToolSet = ToolSet>(): StopCondition<TOOLS> {
  return ({ steps }) => shouldStopForRepetition((steps as ReadonlyArray<StepLike>).map(toStepSignature));
}

/**
 * Does the step history contain a systemic transfer block (quota / auth / VIP) with
 * nothing landed? The agent loop should stop — every candidate will fail the same way.
 * Reads the systemicBlock field that transferCandidate / transferUntilLanded surface.
 */
export function hasSystemicTransferBlock(steps: ReadonlyArray<StepLike>): boolean {
  let hasBlock = false;
  let anythingLanded = false;
  for (const step of steps) {
    for (const result of step.toolResults ?? []) {
      const output = result.output as
        | {
            systemicBlock?: { reason: string };
            attempt?: { status?: string; materializedFileIds?: ReadonlyArray<unknown> };
            transferredCandidateId?: string | null;
            staging?: ReadonlyArray<unknown>;
            landed?: ReadonlyArray<unknown>;
          }
        | undefined;
      if (output?.systemicBlock) {
        hasBlock = true;
      }
      // Something landed ⇒ the account CAN transfer, so a later systemic-looking
      // message is not an account block. Check the ACTUAL landed files, not just the
      // status flag: a provider can materialize files yet mark the attempt failed
      // (e.g. quark), and the truth is the landing point (materializedFileIds /
      // staging / landed tree), per the "trust the reread, not the prediction" rule.
      if (
        output?.attempt?.status === "succeeded" ||
        Boolean(output?.transferredCandidateId) ||
        (output?.attempt?.materializedFileIds?.length ?? 0) > 0 ||
        (output?.staging?.length ?? 0) > 0 ||
        (output?.landed?.length ?? 0) > 0
      ) {
        anythingLanded = true;
      }
    }
  }
  // Only a block if nothing landed — if something transferred, the account works.
  return hasBlock && !anythingLanded;
}

/** A StopCondition that fires when a systemic transfer block is detected. */
export function buildSystemicBlockStop<TOOLS extends ToolSet = ToolSet>(): StopCondition<TOOLS> {
  return ({ steps }) => hasSystemicTransferBlock(steps as ReadonlyArray<StepLike>);
}

/**
 * 病1 fix (2026-07-06 GITS incident): reportNoCoverage was registered as an
 * ordinary evidence tool, so an honest no-coverage report did NOT end the run —
 * the model idled, re-read skills, and double-reported (2.5 min of dead tail).
 * A SUCCESSFUL report (the sandbox's §9 evidence check passed — output carries
 * no `error`) is a terminal declaration: stop the loop immediately. A REFUSED
 * report ({error: SANDBOX_NO_PROVIDER_EVIDENCE...}) keeps the loop alive — that
 * refusal is an infrastructure guard, not an honest result.
 */
export function hasSuccessfulNoCoverageReport(steps: ReadonlyArray<StepLike>): boolean {
  for (const step of steps) {
    if (!(step.toolCalls ?? []).some((c) => c.toolName === "reportNoCoverage")) {
      continue;
    }
    for (const result of step.toolResults ?? []) {
      // NOTE: TransferToolResult carries systemicBlock.reason at a NESTED level;
      // this shallow cast only sees top-level fields, so a systemic-block result
      // can never trip the reason check.
      const output = result.output as
        | { error?: unknown; reason?: unknown; searchesPerformed?: number }
        | undefined;
      if (output && output.error === undefined && output.reason !== undefined) {
        return true;
      }
    }
  }
  return false;
}

/** A StopCondition that ends the loop once the agent has successfully reported no coverage. */
export function buildNoCoverageStop<TOOLS extends ToolSet = ToolSet>(): StopCondition<TOOLS> {
  return ({ steps }) => hasSuccessfulNoCoverageReport(steps as ReadonlyArray<StepLike>);
}

/** Whether any step carries a SUCCESSFUL finish result — the coverage summary,
 *  error-free AND coverageMet:true. Mirrors hasSuccessfulNoCoverageReport: finish
 *  is the symmetric terminal declaration — 复联4 live (2026-07-17) showed the model
 *  calling finish ×3 in a row (~2 wasted steps) because only reportNoCoverage had
 *  a mechanical stop. Two cases deliberately do NOT stop:
 *  - {error} result (premature call stays recoverable);
 *  - coverageMet:false — unlike reportNoCoverage (whose §9 guard REJECTS a
 *    premature report), sandbox.finish() has no guard and always returns the
 *    summary, so a first-move premature finish would otherwise hard-kill the run
 *    with nothing done. Unmet coverage hands judgment back to the model; a model
 *    that loops finish anyway is caught by the repetition stop / step cap. */
export function hasSuccessfulFinish(steps: ReadonlyArray<StepLike>): boolean {
  return steps.some((step) => (step.toolResults ?? []).some((result, index) => {
    const name = result.toolName ?? step.toolCalls?.[index]?.toolName;
    const output = result.output as {
      error?: unknown;
      coverageMet?: unknown;
      finished?: { coverageMet: boolean };
    } | undefined;
    if (!output || output.error !== undefined) return false;
    return (name === "finish" && output.coverageMet === true) ||
      (name === "markObtained" && output.finished?.coverageMet === true);
  }));
}

/** A StopCondition that ends the loop once the agent has successfully declared finish. */
export function buildFinishStop<TOOLS extends ToolSet = ToolSet>(): StopCondition<TOOLS> {
  return ({ steps }) => hasSuccessfulFinish(steps as ReadonlyArray<StepLike>);
}

/** A recovery does not search, and an episode the DB already has is not re-fetched. */
export const RECOVERY_WRAP_UP_REMINDER =
  "【进度提醒】这次整理快到上限了。请:① 已确认是季目录缺的视频,moveToSeason 入季并 markObtained;② 还没判断清楚的文件不要删,也不要 discardStaging——留着,下次会再整理;③ finish。";

export function prepareStepReminder(input: {
  stepNumber: number;
  maxSteps: number;
  apiCallsSpent?: number;
  remindWithinSteps?: number;
  budgetSoftAt?: number;
  /** Leftover recovery: one reminder, never the acquisition wrap-up. */
  stagingRecovery?: boolean;
}): string | undefined {
  const stepNudge = stepReflectionNudge(input.stepNumber, input.maxSteps, input.remindWithinSteps);
  const budgetNudge = budgetReflectionNudge(input.apiCallsSpent, input.budgetSoftAt);
  if (input.stagingRecovery) {
    return stepNudge !== null || budgetNudge !== null
      ? RECOVERY_WRAP_UP_REMINDER
      : undefined;
  }
  const nudges = [stepNudge, budgetNudge].filter((nudge): nudge is string => nudge !== null);
  return nudges.length > 0 ? nudges.join("\n") : undefined;
}

/** Fold evidence only in the model's view. Keep tool call IDs, refusals and
 *  the latest successful tree for each directory (one all-target view covers every season). */
export function compactAcquisitionMessages(messages: ModelMessage[]): ModelMessage[] {
  const targetScopes = new Map<string, number | "all">();
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type !== "tool-call" || part.toolName !== "inspectTargetDir") continue;
      const input = part.input as { season?: number } | undefined;
      targetScopes.set(part.toolCallId, input?.season ?? "all");
    }
  }

  const seenTrees = new Set<string | number>();
  let age = 1;
  const compacted = [...messages];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role === "assistant") age++;
    if (message.role !== "tool") continue;
    let changed = false;
    const content = [...message.content];
    // Update scope tracking from newest to oldest, including results we keep intact.
    for (let j = content.length - 1; j >= 0; j--) {
      const part = content[j]!;
      if (part.type !== "tool-result" || part.output.type !== "json") continue;
      const value = part.output.value;
      let summary: string | undefined;
      if (part.toolName === "inspectStaging" || part.toolName === "inspectTargetDir") {
        if (!Array.isArray(value)) continue;
        const scope = part.toolName === "inspectStaging" ? "staging" : targetScopes.get(part.toolCallId);
        if (scope === undefined) continue;
        const superseded = seenTrees.has(scope) || (typeof scope === "number" && seenTrees.has("all"));
        seenTrees.add(scope);
        if (superseded && age > 2) {
          summary = `[已折叠历史目录树：${scope === "staging" ? "暂存" : scope === "all" ? "目标目录" : `第 ${scope} 季`}] ${value.length} 项`;
        }
      } else if (age > 2 && (part.toolName === "viewResourceSnapshot" || part.toolName === "searchResources")) {
        if (!value || typeof value !== "object" || Array.isArray(value) || typeof value["candidateCount"] !== "number") continue;
        const keyword = typeof value["keyword"] === "string"
          ? value["keyword"].replace(/\s+/g, " ").slice(0, 100)
          : "预搜";
        const id = typeof value["snapshotId"] === "string" ? `，快照=${value["snapshotId"]}` : "";
        summary = `[已折叠历史搜索快照：关键词=${keyword}${id}，共 ${value["candidateCount"]} 条]`;
      }
      if (summary) {
        content[j] = { ...part, output: { type: "text", value: summary } };
        changed = true;
      }
    }
    if (changed) compacted[i] = { ...message, content };
  }
  return compacted;
}
