// tests/config/config.test.ts
import { describe, it, expect } from "vitest";
import { loadEnvConfig } from "../../src/config/env.js";
import { loadProjectsManifest, getProjectProfile } from "../../src/config/projects.js";

describe("config loaders", () => {
  it("loads defaults and parses fallback provider list", () => {
    const cfg = loadEnvConfig({
      DISCORD_VOICE_TOKEN: "tok",
      DISCORD_CLIENT_ID: "123",
      DISCORD_GUILD_ID: "1567153206453207121",
      OWNER_USER_ID: "467419411557515275",
      JARVIS_ACCESS_ROLE_ID: "1588258254738423839",
    });
    expect(cfg.commandSttProvider).toBe("voxtype-parakeet");
    expect(cfg.passiveSttProvider).toBe("elevenlabs");
    expect(cfg.passiveSttFallback).toEqual(["groq", "voxtype-cohere"]);
    expect(cfg.agyModel).toBe("gemini-helium-low");
  });

  it("rejects missing required Discord credentials", () => {
    expect(() => loadEnvConfig({})).toThrow(/DISCORD_VOICE_TOKEN/);
  });

  it("rejects unknown project slug in getProjectProfile", () => {
    const manifest = loadProjectsManifest("projects.json");
    expect(getProjectProfile(manifest, "waybill").repoPath).toBe("/home/eyas/Projects/WayBill");
    expect(() => getProjectProfile(manifest, "../runbooks")).toThrow(/Unknown project slug/);
  });
});

it("rejects prototype keys and invalid providers", () => {
  expect(() => getProjectProfile(loadProjectsManifest("projects.json"), "constructor")).toThrow();
  expect(() => loadEnvConfig({DISCORD_VOICE_TOKEN:"fake", DISCORD_CLIENT_ID:"1", PASSIVE_STT_FALLBACK:"bogus"})).toThrow(/PASSIVE_STT_FALLBACK/);
});
