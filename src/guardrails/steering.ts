import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export function enqueueSteering(queuePath: string, text: string) {
  const clean = text.trim();
  if (!clean) return;
  fs.mkdirSync(path.dirname(queuePath), { recursive: true, mode: 0o700 });
  fs.appendFileSync(queuePath, JSON.stringify({ text: clean }) + "\n", { mode: 0o600 });
}

export function drainSteering(queuePath: string): string[] {
  if (!fs.existsSync(queuePath)) return [];
  const draining = `${queuePath}.${randomUUID()}.draining`;
  try {
    fs.renameSync(queuePath, draining);
  } catch {
    return [];
  }
  try {
    const raw = fs.readFileSync(draining, "utf8");
    const items: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (typeof parsed?.text === "string" && parsed.text.trim()) items.push(parsed.text.trim());
      } catch {
        /* ignore malformed line */
      }
    }
    return items;
  } finally {
    fs.rmSync(draining, { force: true });
  }
}

export function clearSteering(queuePath: string) {
  fs.rmSync(queuePath, { force: true });
}
