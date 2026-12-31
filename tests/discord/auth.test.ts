// tests/discord/auth.test.ts
import { describe, it, expect } from "vitest";
import { hasJarvisAccess, isOwner, detectArabicWakeCommand } from "../../src/discord/auth.js";
import { buildSlashCommands } from "../../src/discord/commands.js";

const cfg = { ownerUserId: "467419411557515275", jarvisAccessRoleId: "1588258254738423839" };

describe("Discord auth and commands", () => {
  it("grants Jarvis Access to owner or role holder and denies guests", () => {
    expect(hasJarvisAccess("467419411557515275", [], cfg)).toBe(true);
    expect(hasJarvisAccess("1089621752218390678", ["1588258254738423839"], cfg)).toBe(true);
    expect(hasJarvisAccess("999", ["111"], cfg)).toBe(false);
    expect(isOwner("1089621752218390678", cfg)).toBe(false);
  });

  it("detects Arabic wake trigger in passive transcript", () => {
    expect(detectArabicWakeCommand("يا جارفس شو قررنا بخصوص DocuWare؟")).toContain("DocuWare");
    expect(detectArabicWakeCommand("خلينا نكمل شغلة التقرير")).toBeNull();
  });

  it("populates /join project choices strictly from manifest keys", () => {
    const cmds = buildSlashCommands({ projects: { waybill: { slug: "waybill", domain: "university", kbFiles: [], repoPath: "/tmp", allowedDiscordChannels: [] } } });
    const join = cmds.find((c) => c.name === "join");
    expect(join?.options?.[0]?.choices).toEqual([{ name: "waybill", value: "waybill" }]);
  });
});

it("finds a delimited wake phrase and ignores substrings or empty requests", () => {
  expect(detectArabicWakeCommand("hello. Hey, Jarvis! Show scope")).toBe("Show scope");
  expect(detectArabicWakeCommand("They Jarvison")).toBeNull();
  expect(detectArabicWakeCommand("يا جارفس")).toBeNull();
  expect(detectArabicWakeCommand("يا جارفيس، وين الملف؟")).toBe("وين الملف؟");
});
