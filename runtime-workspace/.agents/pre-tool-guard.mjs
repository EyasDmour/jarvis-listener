import fs from "node:fs";

let verdict = { decision: "deny", reason: "Jarvis policy missing or invalid" };
try {
  const { guardToolCall } = await import("../../src/guardrails/policy.ts");
  const { toolCall } = JSON.parse(fs.readFileSync(0, "utf8"));
  verdict = guardToolCall(process.env.JARVIS_POLICY_PATH, toolCall);
} catch {
  // A hook error must still produce an explicit denial with exit status zero.
}
process.stdout.write(JSON.stringify(verdict) + "\n");
