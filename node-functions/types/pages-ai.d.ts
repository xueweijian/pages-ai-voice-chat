import type WebSocket from 'ws';
export interface AsrSocketHandle {
    socket: WebSocket;
    engineModelType: string;
    voiceId: string;
}
export interface AsrBinding {
    createSocket(): Promise<AsrSocketHandle>;
}
export type ChatMessage = {
    role: 'system' | 'user' | 'assistant';
    content: string;
};
export interface LlmBinding {
    complete(messages: ChatMessage[]): Promise<string>;
}
export interface TtsSynthesizeOptions {
    signal?: AbortSignal;
}
export interface TtsBinding {
    synthesize(text: string, options?: TtsSynthesizeOptions): Promise<Array<{
        data: string;
    }>>;
}
export interface PagesAIShape {
    asr: AsrBinding;
    llm: LlmBinding;
    tts: TtsBinding;
}
export type PagesAiInitOptions = {
    apiToken: string;
};
export declare class PagesAI implements PagesAIShape {
    asr: AsrBinding;
    llm: LlmBinding;
    tts: TtsBinding;
    constructor(options: PagesAiInitOptions);
}
declare global {
    var PagesAI: typeof PagesAI;
}
