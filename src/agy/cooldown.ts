export class MistakeCooldown {
  private seen = new Map<string, number>();
  constructor(private windowMs = 180000) {}
  shouldAllow(topicKey: string, nowMs = Date.now()) {
    const key = topicKey.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
    if (!key || nowMs - (this.seen.get(key) ?? -Infinity) < this.windowMs) return false;
    this.seen.set(key, nowMs);
    return true;
  }
}
