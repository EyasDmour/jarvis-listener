import type { AppConfig } from "../config/env.js";

export function isOwner(userId: string, cfg: Pick<AppConfig,"ownerUserId">) {
  return userId === cfg.ownerUserId;
}
export function hasJarvisAccess(userId: string, roleIds: readonly string[],
    cfg: Pick<AppConfig,"ownerUserId"|"jarvisAccessRoleId">) {
  return isOwner(userId, cfg) || roleIds.includes(cfg.jarvisAccessRoleId);
}

export function detectArabicWakeCommand(text: string): string | null {
  const match = /(?:^|[^\p{L}\p{N}])(?:يا[\s،,]+جارف[ي]?س|hey[\s,]+jarvis)(?=$|[^\p{L}\p{N}])[\s.,،:!?؟-]*(.*)$/isu.exec(text);
  return match?.[1].trim() || null;
}
