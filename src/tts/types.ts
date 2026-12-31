export interface TtsOutput {
  speak(text: string): Promise<void>;
}
