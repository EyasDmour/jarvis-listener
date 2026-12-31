import { apiKey, multipart, type SttProvider } from "./types.js";
export const elevenlabs: SttProvider = {
  name: "elevenlabs",
  transcribeFile(file, opts) {
    return multipart(this.name, file, "https://api.elevenlabs.io/v1/speech-to-text",
      { "xi-api-key": apiKey("ELEVENLABS_API_KEY") },
      { model_id:"scribe_v2", diarize:"false", timestamps_granularity:"word", language_code:opts?.languageHint });
  },
};
