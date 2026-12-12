import { expect, it, vi } from "vitest";
import { readAgentConfig, writeAgentConfig } from "./config-io";

const db = vi.hoisted(() => new Map<string, string>());
vi.mock("../workflow-runtime", () => ({
  getAccountScopedSettings: (id: string) => ({ getSetting: async (key: string) => db.get(id + key) ?? null }),
  getWorkflowRepository: () => ({
    setAccountSetting: async (id: string, key: string, value: string) => db.set(id + key, value),
    listConnectedStorages: async () => [],
  }),
  getLlmConfig: async () => ({}), getQualityPreference: async () => undefined,
  getPreferredLanguage: async () => undefined, getDailySweepTime: async () => "08:00",
  getProwlarrConfig: async () => ({}), PANSOU_BASE_URL_SETTING_KEY: "pan", TMDB_API_KEY_SETTING_KEY: "tmdb",
}));

it("persists a scoped OMDb secret, never returns it and rejects placeholder writes", async () => {
  vi.stubEnv("OMDB_API_KEY", "");
  try {
    expect(await writeAgentConfig("one", { omdbApiKey: "private-value" })).toEqual({ ok: true, updated: ["omdbApiKey"] });
    expect(db.get("oneomdbApiKey")).toBe("private-value");
    const config = await readAgentConfig("one");
    expect(config.omdbApiKey).toBe("***");
    expect(JSON.stringify(config)).not.toContain("private-value");
    expect((await readAgentConfig("two")).omdbApiKey).toBeNull();
    expect((await writeAgentConfig("one", { omdbApiKey: "***" })).ok).toBe(false);
    await writeAgentConfig("one", { omdbApiKey: "" });
    vi.stubEnv("OMDB_API_KEY", "env-value");
    expect((await readAgentConfig("one")).omdbApiKey).toBe("***");
  } finally {
    vi.unstubAllEnvs();
  }
});
