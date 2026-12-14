import { OMDB_SETTING, normalizeOmdbKey, resolveOmdbKey, refreshDiscovery } from "../omdb";
import { parseNtfyConfig, resolveNtfyConfig, type NtfyConfig } from "@media-track/workflow";
import {
  getWorkflowRepository,
  getAccountScopedSettings,
  getLlmConfig,
  getQualityPreference,
  getPreferredLanguage,
  getDailySweepTime,
  getProwlarrConfig,
  LLM_BASE_URL_SETTING_KEY,
  LLM_API_KEY_SETTING_KEY,
  LLM_MODEL_ID_SETTING_KEY,
  QUALITY_PREFERENCE_SETTING_KEY,
  PREFERRED_LANGUAGE_SETTING_KEY,
  DAILY_SWEEP_TIME_SETTING_KEY,
  PANSOU_BASE_URL_SETTING_KEY,
  PANSOU_HEALTH_SETTING_KEY,
  PROWLARR_BASE_URL_SETTING_KEY,
  PROWLARR_API_KEY_SETTING_KEY,
  TMDB_API_KEY_SETTING_KEY,
} from "../workflow-runtime";

const PUSH_CHANNEL_KEYS = ["bark", "serverchan", "wecom", "webhook"] as const;
type PushChannelKey = (typeof PUSH_CHANNEL_KEYS)[number];

export interface AgentConfigView {
  llm: { baseURL: string | null; modelId: string | null; apiKey: string | null };
  qualityPreference: string | undefined;
  preferredLanguage: string | undefined;
  dailySweepTime: string;
  pansouBaseUrl: string | null;
  prowlarr: { baseURL: string; apiKey: string | null } | null;
  omdbApiKey: string | null;
  tmdbApiKey: string | null;
  push: Partial<Record<PushChannelKey, string>> & { ntfy?: Omit<NtfyConfig, "token"> & { token: string | null } };
  storages: Array<{ id: string; brand: string; name: string | null }>;
}

/** Mask a secret: keep last 4 chars if long enough, else full mask. */
export function maskSecret(value: string | null | undefined): string | null {
  const v = value?.trim();
  if (!v) {
    return null;
  }
  return v.length > 8 ? `***${v.slice(-4)}` : "***";
}

/** True when a write value looks like a masked placeholder being echoed back. */
export function isMaskedPlaceholder(value: string): boolean {
  return value.includes("***");
}

export async function readAgentConfig(accountId: string): Promise<AgentConfigView> {
  const settings = getAccountScopedSettings(accountId);
  const repository = getWorkflowRepository();
  const [llm, quality, language, sweepTime, prowlarr, storageRows] = await Promise.all([
    getLlmConfig(settings),
    getQualityPreference(settings),
    getPreferredLanguage(settings),
    getDailySweepTime(repository),
    getProwlarrConfig(settings),
    repository.listConnectedStorages(accountId),
  ]);
  const pansou = (await settings.getSetting(PANSOU_BASE_URL_SETTING_KEY))?.trim() || null;
  const tmdbKey = (await settings.getSetting(TMDB_API_KEY_SETTING_KEY))?.trim() || null;

  const push: AgentConfigView["push"] = {};
  for (const key of PUSH_CHANNEL_KEYS) {
    const value = (await settings.getSetting(`push_${key}`))?.trim();
    if (value) {
      const masked = maskSecret(value);
      if (masked) {
        push[key] = masked;
      }
    }
  }

  const ntfy = await resolveNtfyConfig(settings);
  if (ntfy) push.ntfy = { ...ntfy, token: maskSecret(ntfy.token) };

  return {
    llm: {
      baseURL: llm.baseURL ?? null,
      modelId: llm.modelId ?? null,
      apiKey: maskSecret(llm.apiKey),
    },
    qualityPreference: quality,
    preferredLanguage: language,
    dailySweepTime: sweepTime,
    pansouBaseUrl: pansou,
    prowlarr: prowlarr.baseURL
      ? { baseURL: prowlarr.baseURL, apiKey: maskSecret(prowlarr.apiKey) }
      : null,
    omdbApiKey: await resolveOmdbKey(settings) ? "***" : null,
    tmdbApiKey: maskSecret(tmdbKey),
    push,
    storages: storageRows.map((row) => ({
      id: row.id,
      brand: row.provider,
      name: row.label,
    })),
  };
}

export interface AgentConfigWriteInput {
  llm?: { baseURL?: string; modelId?: string; apiKey?: string };
  qualityPreference?: string;
  preferredLanguage?: string;
  dailySweepTime?: string;
  pansouBaseUrl?: string;
  prowlarr?: { baseURL?: string; apiKey?: string };
  omdbApiKey?: string;
  tmdbApiKey?: string;
  push?: Partial<Record<PushChannelKey, string>> & { ntfy?: Partial<NtfyConfig> & { onlyIfUnset?: boolean } };
}

export type AgentConfigWriteResult =
  | { ok: true; updated: string[] }
  | { ok: false; field: string; message: string };

const QUALITY_VALUES = ["high", "medium"];

/**
 * Partial update: only provided fields are written. Secret fields reject
 * masked placeholders ("***…") so an agent echoing back a read value can
 * never destroy the real secret.
 */
export async function writeAgentConfig(
  accountId: string,
  input: AgentConfigWriteInput,
): Promise<AgentConfigWriteResult> {
  const repository = getWorkflowRepository();
  const updated: string[] = [];

  const setAccount = (key: string, value: string) =>
    repository.setAccountSetting(accountId, key, value);

  const secretFields: Array<[string | undefined, string]> = [
    [input.llm?.apiKey, "llm.apiKey"],
    [input.prowlarr?.apiKey, "prowlarr.apiKey"],
    [input.omdbApiKey, "omdbApiKey"],
    [input.tmdbApiKey, "tmdbApiKey"],
    ...PUSH_CHANNEL_KEYS.map((key): [string | undefined, string] => [input.push?.[key], `push.${key}`]),
    [input.push?.ntfy?.token, "push.ntfy.token"],
  ];
  for (const [value, field] of secretFields) {
    if (value !== undefined && (typeof value !== "string" || isMaskedPlaceholder(value))) {
      return {
        ok: false,
        field,
        message: `拒绝写入脱敏占位值（含 ***）。请提供完整的新值，或不传该字段保持不变。`,
      };
    }
  }

  const pushNtfy = input.push?.ntfy;
  let ntfyValue: string | undefined;
  if (pushNtfy !== undefined) {
    if (!pushNtfy || typeof pushNtfy !== "object" || Array.isArray(pushNtfy)) {
      return { ok: false, field: "push.ntfy", message: "ntfy 配置必须是对象" };
    }
    const current = await resolveNtfyConfig(getAccountScopedSettings(accountId));
    if (!pushNtfy.onlyIfUnset || !current) {
      const next = { ...current, ...pushNtfy };
      if (next.url === "") {
        ntfyValue = "";
      } else {
        const validated = parseNtfyConfig(next);
        if (!validated) return { ok: false, field: "push.ntfy", message: "请输入有效的 ntfy 地址与 Topic" };
        ntfyValue = JSON.stringify(validated);
      }
    }
  }

  if (input.qualityPreference !== undefined) {
    if (!QUALITY_VALUES.includes(input.qualityPreference)) {
      return {
        ok: false,
        field: "qualityPreference",
        message: `无效画质偏好，可选：${QUALITY_VALUES.join(" / ")}`,
      };
    }
    await setAccount(QUALITY_PREFERENCE_SETTING_KEY, input.qualityPreference);
    updated.push("qualityPreference");
  }

  if (input.preferredLanguage !== undefined) {
    await setAccount(PREFERRED_LANGUAGE_SETTING_KEY, input.preferredLanguage.trim());
    updated.push("preferredLanguage");
  }

  if (input.dailySweepTime !== undefined) {
    if (!/^\d{2}:\d{2}$/.test(input.dailySweepTime)) {
      return { ok: false, field: "dailySweepTime", message: "时间格式应为 HH:MM" };
    }
    const [hours, minutes] = input.dailySweepTime.split(":").map(Number);
    if (hours! > 23 || minutes! > 59) {
      return { ok: false, field: "dailySweepTime", message: "时间超出范围" };
    }
    await repository.setSetting(DAILY_SWEEP_TIME_SETTING_KEY, input.dailySweepTime);
    updated.push("dailySweepTime");
  }

  if (input.llm) {
    if (input.llm.baseURL !== undefined) {
      const trimmed = input.llm.baseURL.trim();
      if (trimmed && !/^https?:\/\//.test(trimmed)) {
        return { ok: false, field: "llm.baseURL", message: "baseURL 需以 http(s):// 开头" };
      }
      await setAccount(LLM_BASE_URL_SETTING_KEY, trimmed);
      updated.push("llm.baseURL");
    }
    if (input.llm.modelId !== undefined) {
      await setAccount(LLM_MODEL_ID_SETTING_KEY, input.llm.modelId.trim());
      updated.push("llm.modelId");
    }
    if (input.llm.apiKey !== undefined) {
      await setAccount(LLM_API_KEY_SETTING_KEY, input.llm.apiKey.trim());
      updated.push("llm.apiKey");
    }
  }

  if (input.pansouBaseUrl !== undefined) {
    const trimmed = input.pansouBaseUrl.trim();
    if (trimmed) {
      // 格式校验与设置页共用同一 helper(validatePanSouBaseUrlFormat),免得两条
      // 入口的校验与文案再次漂移(Copilot 评审)。
      const { probePanSou, validatePanSouBaseUrlFormat } = await import("../pansou-probe");
      const format = validatePanSouBaseUrlFormat(trimmed);
      if (!format.ok) {
        return { ok: false, field: "pansouBaseUrl", message: format.message };
      }
      // 与设置页同一条规矩:存之前真打一次,打不通/不是 PanSou 就不存。
      // agent 走这条路径改配置时同样不能把一个坏地址写进去。
      const { getServiceProxyFetch } = await import("../service-proxy");
      const probe = await probePanSou(trimmed, { fetchImpl: await getServiceProxyFetch(getAccountScopedSettings(accountId), "pansou") ?? ((input, init) => globalThis.fetch(input, init)) });
      if (!probe.ok) {
        return { ok: false, field: "pansouBaseUrl", message: probe.message };
      }
    }
    await setAccount(PANSOU_BASE_URL_SETTING_KEY, trimmed);
    // 清空时一并清掉探活结论,免得设置页对着不存在的自建源继续告警。
    await setAccount(PANSOU_HEALTH_SETTING_KEY, trimmed ? "ok" : "");
    updated.push("pansouBaseUrl");
  }

  if (input.prowlarr) {
    if (input.prowlarr.baseURL !== undefined) {
      const trimmed = input.prowlarr.baseURL.trim();
      if (trimmed && !/^https?:\/\//.test(trimmed)) {
        return { ok: false, field: "prowlarr.baseURL", message: "baseURL 需以 http(s):// 开头" };
      }
      await setAccount(PROWLARR_BASE_URL_SETTING_KEY, trimmed);
      updated.push("prowlarr.baseURL");
    }
    if (input.prowlarr.apiKey !== undefined) {
      await setAccount(PROWLARR_API_KEY_SETTING_KEY, input.prowlarr.apiKey.trim());
      updated.push("prowlarr.apiKey");
    }
  }

  if (input.omdbApiKey !== undefined) {
    try {
      const key = normalizeOmdbKey(input.omdbApiKey);
      if ((input.omdbApiKey.trim() && !key) || isMaskedPlaceholder(key)) {
        return { ok: false, field: "omdbApiKey", message: "请提供有效的 OMDb API Key" };
      }
      await setAccount(OMDB_SETTING, key);
      updated.push("omdbApiKey");
    } catch {
      return { ok: false, field: "omdbApiKey", message: "OMDb 配置保存失败" };
    }
  }

  if (input.tmdbApiKey !== undefined) {
    await setAccount(TMDB_API_KEY_SETTING_KEY, input.tmdbApiKey.trim());
    updated.push("tmdbApiKey");
  }

  if (input.push) {
    for (const key of PUSH_CHANNEL_KEYS) {
      const value = input.push[key];
      if (value !== undefined) {
        await setAccount(`push_${key}`, value.trim());
        updated.push(`push.${key}`);
      }
    }
  }

  if (ntfyValue !== undefined) {
    await setAccount("push_ntfy", ntfyValue);
    updated.push("push.ntfy");
  }
  if (updated.includes("omdbApiKey") || updated.includes("tmdbApiKey")) refreshDiscovery(accountId);
  return { ok: true, updated };
}
