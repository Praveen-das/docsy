import axios from "axios";
import { api, getOrFetchToken } from "@/lib/api-client";

export interface StreamChatParams {
  convId: string;
  assistantMessageId: string;
  streamChannelId: string;
  content: string;
  conversationHistory: { role: "user" | "assistant"; content: string }[];
  skipUserPersistence?: boolean;
  replaceAssistantMessageId?: string;
  customPrompt?: string;
  onTyping: () => void;
  onChunk: (accumulatedText: string) => void;
  onComplete: (fullText: string) => void;
  onError: (errorDetail: string) => void;
}

export interface ResumeChatStreamParams {
  convId: string;
  streamChannelId: string;
  onTyping: () => void;
  onChunk: (accumulatedText: string) => void;
  onComplete: (fullText: string) => void;
  onError: (errorDetail: string) => void;
}

/**
 * Extracts a human-friendly error message from server or network errors.
 */
function extractStreamErrorMessage(err: unknown): string {
  let errorDetail = "Failed to generate response";
  if (axios.isAxiosError(err)) {
    errorDetail =
      (err.response?.data as { error?: string })?.error || err.message || errorDetail;
  } else if (err instanceof Error) {
    errorDetail = err.message;
  }
  return errorDetail;
}

/**
 * Reads chunks from a ReadableStream, batches DOM updates with RAF, and handles typing indicators.
 */
async function consumeStreamReader(
  streamData: unknown,
  onTyping: () => void,
  onChunk: (accumulatedText: string) => void
): Promise<string> {
  const reader =
    (streamData as ReadableStream<Uint8Array>)?.getReader?.() ||
    (streamData as { body?: ReadableStream<Uint8Array> })?.body?.getReader?.();

  if (!reader) {
    throw new Error("No readable stream response from server");
  }

  let rafId: number | null = null;
  const decoder = new TextDecoder();
  let fullText = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      const rawChunk = decoder.decode(value, { stream: true });
      if (rawChunk.includes("\0")) {
        onTyping();
      }

      const chunk = rawChunk.replace(/\0/g, "");
      if (!chunk || !chunk.trim()) continue;

      fullText += chunk;

      if (rafId === null && typeof requestAnimationFrame !== "undefined") {
        rafId = requestAnimationFrame(() => {
          onChunk(fullText);
          rafId = null;
        });
      } else if (typeof requestAnimationFrame === "undefined") {
        onChunk(fullText);
      }
    }
  } finally {
    if (rafId !== null && typeof cancelAnimationFrame !== "undefined") {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  return fullText;
}

const MAX_RESUME_ATTEMPTS = 2;

function isNonRetryableHttpError(err: unknown): boolean {
  if (!axios.isAxiosError(err) || !err.response) return false;
  return err.response.status >= 400 && err.response.status < 500;
}

function waitForReconnect(attempt: number): Promise<void> {
  const delayMs = attempt * 1000;
  if (typeof window === "undefined" || navigator.onLine) {
    return new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.removeEventListener("online", finish);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, 20_000);
    window.addEventListener("online", finish, { once: true });
  });
}

async function readRealtimeResumeStream({
  convId,
  streamChannelId,
  onTyping,
  onChunk,
}: {
  convId: string;
  streamChannelId: string;
  onTyping: () => void;
  onChunk: (accumulatedText: string) => void;
}): Promise<string> {
  const res = await api.get<ReadableStream<Uint8Array>>(
    `/api/conversations/${convId}/messages/stream?id=${streamChannelId}`,
    {
      responseType: "stream",
      adapter: "fetch",
    }
  );
  return consumeStreamReader(res.data, onTyping, onChunk);
}

async function resumeWithRetries(
  params: {
    convId: string;
    streamChannelId: string;
    onTyping: () => void;
    onChunk: (accumulatedText: string) => void;
  },
  startAttempt: number
): Promise<string> {
  for (let attempt = startAttempt; attempt <= MAX_RESUME_ATTEMPTS; attempt++) {
    try {
      if (attempt > 0) await waitForReconnect(attempt);
      return await readRealtimeResumeStream(params);
    } catch (err: unknown) {
      if (isNonRetryableHttpError(err) || attempt === MAX_RESUME_ATTEMPTS) {
        throw err;
      }
    }
  }
  throw new Error("Exhausted stream resume attempts");
}

/**
 * Streams chat directly from POST and falls back to Upstash Realtime resume on mid-stream drops.
 */
export async function streamChatResponse({
  convId,
  assistantMessageId,
  streamChannelId,
  content,
  conversationHistory,
  skipUserPersistence,
  replaceAssistantMessageId,
  customPrompt,
  onTyping,
  onChunk,
  onComplete,
  onError,
}: StreamChatParams): Promise<void> {
  let streamOpened = false;

  try {
    const token = await getOrFetchToken(convId);
    if (!token) {
      throw new Error("Unable to acquire conversation authorization token");
    }

    const res = await api.post<ReadableStream<Uint8Array>>(
      `/api/conversations/${convId}/messages/stream`,
      {
        messageId: assistantMessageId,
        streamChannelId,
        conversationId: convId,
        content,
        conversationHistory,
        skipUserPersistence,
        replaceAssistantMessageId,
        customPrompt,
      },
      {
        responseType: "stream",
        adapter: "fetch",
      }
    );

    streamOpened = true;
    const fullText = await consumeStreamReader(res.data, onTyping, onChunk);
    onComplete(fullText);
  } catch (err: unknown) {
    if (streamOpened && !isNonRetryableHttpError(err)) {
      try {
        const resumedText = await resumeWithRetries(
          { convId, streamChannelId, onTyping, onChunk },
          1
        );
        onComplete(resumedText);
        return;
      } catch (resumeErr: unknown) {
        err = resumeErr;
      }
    }

    console.error("Stream error in chat client:", err);
    onError(extractStreamErrorMessage(err));
  }
}

/**
 * Resumes an existing durable chat stream without re-triggering generation.
 */
export async function resumeChatStream({
  convId,
  streamChannelId,
  onTyping,
  onChunk,
  onComplete,
  onError,
}: ResumeChatStreamParams): Promise<void> {
  try {
    const fullText = await resumeWithRetries(
      { convId, streamChannelId, onTyping, onChunk },
      0
    );
    onComplete(fullText);
  } catch (err: unknown) {
    console.error("Resume stream error in chat client:", err);
    onError(extractStreamErrorMessage(err));
  }
}
