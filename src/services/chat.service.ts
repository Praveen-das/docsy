import { streamText, toUIMessageStream, type UIMessageChunk } from "ai";
import { persistMessage, updateMessage } from "@/services/conversation.service";
import { updateConversationTitleIfDefault } from "@/services/title.service";
import { incrementQueryCount, getUserProfile } from "@/services/user.service";
import { executeRAG, type RAGResult } from "@/services/rag.service";
import { verifyConversationToken } from "@/lib/conversation-token";
import { getChatModel } from "@/lib/ai";
import { realtime } from "@/lib/realtime";
import { elapsedMs, timeOperation } from "@/lib/profiler";
import { logger } from "@/lib/logger";
import type { HistoryMessage } from "@/lib/validations/chat.schema";
import type { ChatWorkflowPayload } from "@/types/chat.types";

const EMITTED_CHUNK_TYPES = new Set<string>(["text-delta", "finish", "error"]);

export type ChatPreflightResult =
  | {
      success: true;
      documentIds: string[];
      isFastPath: true;
    }
  | {
      success: false;
      error: "UNAUTHORIZED" | "QUOTA_EXCEEDED";
    };

export interface VerifyChatPreflightParams {
  userId: string;
  conversationId: string;
  incomingToken?: string | null;
}

/**
 * Preflight verification for the streaming chat pipeline:
 * Requires a valid, cryptographically signed conversation capability token.
 * If the token is absent, tampered, or expired, access is strictly unauthorized (zero DB lookups).
 */
export async function verifyChatPreflight({
  userId,
  conversationId,
  incomingToken,
}: VerifyChatPreflightParams): Promise<ChatPreflightResult> {
  // 1. Strict Authorization: Reject immediately if token is missing
  if (!incomingToken) {
    return { success: false, error: "UNAUTHORIZED" };
  }

  // 2. In-memory cryptographic verification (<0.05ms)
  const tokenPayload = await timeOperation("conv", () =>
    verifyConversationToken(incomingToken)
  );

  // 3. Verify user ownership and conversation ID match
  if (
    !tokenPayload ||
    tokenPayload.userId !== userId ||
    tokenPayload.conversationId !== conversationId
  ) {
    return { success: false, error: "UNAUTHORIZED" };
  }

  // 4. Daily query quota check (only operation hitting Redis)
  const quotaAllowed = await timeOperation("quota", () =>
    incrementQueryCount(userId)
  );

  if (!quotaAllowed) {
    return { success: false, error: "QUOTA_EXCEEDED" };
  }

  return {
    success: true,
    documentIds: tokenPayload.documentIds,
    isFastPath: true,
  };
}

export interface DispatchChatPipelineParams {
  userId: string;
  conversationId: string;
  content: string;
  documentIds: string[];
  conversationHistory?: HistoryMessage[];
  skipUserPersistence?: boolean;
  customPrompt?: string;
}

export interface ChatPipelineResult {
  ragResult: RAGResult;
  persistUserPromise: Promise<unknown>;
}

/**
 * Dispatches non-blocking user message persistence and executes the RAG retrieval pipeline.
 */
export async function dispatchChatPipeline({
  userId,
  conversationId,
  content,
  documentIds,
  conversationHistory,
  skipUserPersistence = false,
  customPrompt,
}: DispatchChatPipelineParams): Promise<ChatPipelineResult> {
  // Fire-and-forget user message persistence in background if not explicitly skipped
  const persistUserPromise = skipUserPersistence
    ? Promise.resolve(null)
    : timeOperation("persist", async () =>
        persistMessage({
          conversationId,
          role: "user",
          content,
        }).catch((err) => {
          logger.error("chat.user_message_persist_failed", {
            userId,
            conversationId,
            error: err instanceof Error ? err.message : String(err),
          });
          return null;
        })
      );

  // Resolve active custom prompt from params or fallback to user profile in DB/cache
  // Profile lookup runs concurrently with embedding + retrieval (awaited only when building the prompt)
  const activeCustomPrompt =
    customPrompt ??
    getUserProfile(userId).then((profile) => profile?.customPrompt || undefined);

  // Execute RAG pipeline using verified document IDs from token
  const ragResult = await timeOperation("rag", () =>
    executeRAG(userId, content, documentIds, conversationHistory, 5, activeCustomPrompt)
  );

  return {
    ragResult,
    persistUserPromise,
  };
}

/**
 * Runs RAG + LLM streaming loop, filtering non-emitted chunks and logging stage timings.
 */
async function runChatStreamLoop({
  payload,
  onChunk,
}: {
  payload: ChatWorkflowPayload;
  onChunk: (chunk: UIMessageChunk) => Promise<void> | void;
}): Promise<{ fullText: string; persistUserPromise: Promise<unknown> }> {
  const {
    userId,
    conversationId,
    messageId,
    documentIds,
    content,
    conversationHistory = [],
    skipUserPersistence = false,
    customPrompt,
  } = payload;

  const tStep = performance.now();
  const { ragResult, persistUserPromise } = await dispatchChatPipeline({
    userId,
    conversationId,
    content,
    documentIds,
    conversationHistory,
    skipUserPersistence,
    customPrompt,
  });

  const tStream = performance.now();
  const result = streamText({
    model: getChatModel(),
    system: ragResult.systemPrompt,
    messages: ragResult.promptMessages,
  });

  const stream = toUIMessageStream({
    stream: result.stream,
    generateMessageId: () => messageId,
  });

  let fullText = "";
  let firstReasoningMs: number | null = null;
  let firstTextMs: number | null = null;
  let reasoningChunksSkipped = 0;
  const reader = stream.getReader();

  try {
    while (true) {
      const { done, value: chunk } = await reader.read();
      if (done) break;

      if (chunk.type === "reasoning-delta") {
        reasoningChunksSkipped++;
        if (firstReasoningMs === null) firstReasoningMs = elapsedMs(tStream);
      } else if (chunk.type === "text-delta") {
        if (firstTextMs === null) firstTextMs = elapsedMs(tStream);
        if ("delta" in chunk) fullText += chunk.delta;
      }

      if (!EMITTED_CHUNK_TYPES.has(chunk.type)) continue;
      await onChunk(chunk);
    }
  } finally {
    reader.releaseLock();
    logger.info("chat.stage_timings", {
      conversationId,
      messageId,
      embedQueryMs: ragResult.timings.embedQueryMs,
      queryVectorsMs: ragResult.timings.queryVectorsMs,
      ragTotalMs: ragResult.timings.totalMs,
      streamToFirstReasoningMs: firstReasoningMs,
      streamToFirstTextMs: firstTextMs,
      reasoningChunksSkipped,
      streamTotalMs: elapsedMs(tStream),
      stepBeforePersistMs: elapsedMs(tStep),
    });
  }

  return { fullText, persistUserPromise };
}

/**
 * Awaits user persistence, saves or updates the assistant message, and logs completion.
 */
async function persistAssistantResponse({
  payload,
  fullText,
  persistUserPromise,
}: {
  payload: ChatWorkflowPayload;
  fullText: string;
  persistUserPromise: Promise<unknown>;
}): Promise<void> {
  const { userId, conversationId, messageId, replaceAssistantMessageId } = payload;

  await persistUserPromise;
  if (replaceAssistantMessageId) {
    await updateMessage(userId, conversationId, replaceAssistantMessageId, fullText);
  } else {
    const isUuid =
      messageId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(messageId);
    await persistMessage({
      ...(isUuid ? { id: messageId } : {}),
      conversationId,
      role: "assistant",
      content: fullText,
    });
  }

  logger.info("chat.completed", {
    userId,
    conversationId,
    messageId,
    responseLength: fullText.length,
  });
}

/**
 * Generates and broadcasts a conversation title on the first exchange.
 */
async function generateInitialTitleIfNeeded(
  payload: ChatWorkflowPayload,
  fullText: string
): Promise<string | null | undefined> {
  const { conversationId, userId, content, conversationHistory = [] } = payload;
  if (conversationHistory.length !== 0) return undefined;

  try {
    const generatedTitle = await updateConversationTitleIfDefault({
      conversationId,
      userId,
      userMessage: content,
      assistantMessage: fullText,
    });

    if (generatedTitle) {
      const convChannel = realtime.channel(conversationId);
      await convChannel.emit("ai.chunk", { type: "title", title: generatedTitle });
    }

    return generatedTitle;
  } catch (err) {
    logger.warn("chat.title_generation_failed", {
      conversationId,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/**
 * Streams chat tokens directly in the POST response while mirroring chunks asynchronously
 * to Upstash Realtime and persisting the final reply inside backgroundWork (for Next.js `after()`).
 * Client disconnects stop HTTP enqueueing without cancelling generation or Realtime replay.
 */
export function createDirectChatStream(payload: ChatWorkflowPayload): {
  stream: ReadableStream<Uint8Array>;
  backgroundWork: Promise<void>;
} {
  const channelId = payload.streamChannelId || payload.messageId;
  const channel = realtime.channel(channelId);
  const encoder = new TextEncoder();

  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let clientClosed = false;

  const safeEnqueue = (data: Uint8Array) => {
    if (clientClosed || !controllerRef) return;
    try {
      controllerRef.enqueue(data);
    } catch {
      clientClosed = true;
    }
  };

  const safeClose = () => {
    if (clientClosed || !controllerRef) return;
    clientClosed = true;
    try {
      controllerRef.close();
    } catch {
      // Stream already closed or cancelled
    }
  };

  const safeError = (err: unknown) => {
    if (clientClosed || !controllerRef) return;
    clientClosed = true;
    try {
      controllerRef.error(err);
    } catch {
      // Stream already closed or cancelled
    }
  };

  // Sequential non-blocking queue preserves chunk order in Realtime without stalling token delivery.
  let mirrorQueue: Promise<void> = Promise.resolve();
  const mirrorToRealtime = (chunk: unknown) => {
    mirrorQueue = mirrorQueue
      .then(() => channel.emit("ai.chunk", chunk))
      .then(() => undefined)
      .catch((err) => {
        logger.warn("chat.realtime_mirror_failed", {
          conversationId: payload.conversationId,
          channelId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  };

  let startWork!: () => void;
  const ready = new Promise<void>((resolve) => {
    startWork = resolve;
  });

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      // Flush HTTP response headers and typing indicator immediately.
      safeEnqueue(encoder.encode("\0"));
      startWork();
    },
    cancel() {
      // Only detach the HTTP writer; generation + Realtime mirror + DB save continue in after().
      clientClosed = true;
      startWork();
    },
  });

  const backgroundWork = (async () => {
    await ready;
    mirrorToRealtime({ type: "typing" });

    try {
      const { fullText, persistUserPromise } = await runChatStreamLoop({
        payload,
        onChunk: (chunk) => {
          if (chunk.type === "text-delta" && "delta" in chunk && chunk.delta) {
            safeEnqueue(encoder.encode(chunk.delta));
          } else if (chunk.type === "error") {
            const msg = "errorText" in chunk && typeof chunk.errorText === "string"
              ? chunk.errorText
              : "Stream failed";
            safeError(new Error(msg));
          }
          mirrorToRealtime(chunk);
        },
      });

      safeClose();

      await Promise.all([
        persistAssistantResponse({ payload, fullText, persistUserPromise }),
        mirrorQueue,
      ]);
      await generateInitialTitleIfNeeded(payload, fullText);
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      safeError(err);
      mirrorToRealtime({
        type: "error",
        errorText: errorMessage,
        error: errorMessage,
      });
      await mirrorQueue;
      logger.error("chat.direct_stream_failed", {
        userId: payload.userId,
        conversationId: payload.conversationId,
        messageId: payload.messageId,
        error: errorMessage,
      });
    }
  })();

  return { stream, backgroundWork };
}
