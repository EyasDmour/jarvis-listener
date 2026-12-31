import { apiKey, multipart, type SttProvider } from "./types.js";
export const groq: SttProvider = {
  name: "groq",
  transcribeFile(file, opts) {
    return multipart(this.name, file, "https://api.groq.com/openai/v1/audio/transcriptions",
      { Authorization: "Bearer " + apiKey("GROQ_API_KEY") },
      { model:"whisper-large-v3-turbo", language:opts?.languageHint, response_format:"verbose_json",
        "timestamp_granularities[]":"word" });
  },
};
