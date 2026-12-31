import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { enqueueSteering, drainSteering } from "../../src/guardrails/steering.js";

describe("mid-turn PreInvocation steering queue & hook", () => {
  it("enqueues and atomically drains steering messages once", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-steer-"));
    const qPath = path.join(tmp, "steering-queue.jsonl");
    enqueueSteering(qPath, "Look for 3821 instead");
    enqueueSteering(qPath, "Check KB, not Discord");
    expect(drainSteering(qPath)).toEqual(["Look for 3821 instead", "Check KB, not Discord"]);
    expect(drainSteering(qPath)).toEqual([]);
  });

  it("PreInvocation hook ignores invocationNum 0, injects steering on invocationNum >= 1, and clears queue", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-steer-hook-"));
    const qPath = path.join(tmp, "steering-queue.jsonl");
    enqueueSteering(qPath, "Actually check number 3821");

    const runHook = (invocationNum: number) => {
      const r = spawnSync(process.execPath, ["runtime-workspace/.agents/pre-invocation-steer.mjs"], {
        input: JSON.stringify({ invocationNum, hookEventName: "PreInvocation" }),
        encoding: "utf8",
        env: { ...process.env, JARVIS_STEERING_PATH: qPath },
      });
      expect(r.status).toBe(0);
      return JSON.parse(r.stdout);
    };

    // Initial invocation 0 must leave steering untouched (or empty)
    expect(runHook(0)).toEqual({});
    // Follow-up model call inside the active turn drains and injects steering
    const injected = runHook(1);
    expect(injected.terminationBehavior).toBe("");
    expect(injected.injectSteps).toHaveLength(1);
    expect(injected.injectSteps[0].userMessage).toContain("Actually check number 3821");
    // Second call sees empty queue
    expect(runHook(2)).toEqual({});
  });
});
