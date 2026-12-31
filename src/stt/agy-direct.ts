import type { SttProvider } from "./types.js";
export const audioPrefix = "__AGY_DIRECT_AUDIO__:";
export const agyDirect: SttProvider = {
  name:"agy-direct",
  async transcribeFile(file) {
    return { text:audioPrefix + file, provider:this.name, latencyMs:0 };
  },
};
