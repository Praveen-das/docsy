import { auth } from "@clerk/nextjs/server";
import { after, NextResponse } from "next/server";

import { createRealtimeStream, getStreamHeaders } from "@/lib/stream-reader";
import { createDirectChatStream, verifyChatPreflight } from "@/services/chat.service";
import { chatStreamSchema } from "@/lib/validations/chat.schema";
import type { ChatWorkflowPayload } from "@/types/chat.types";

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/conversations/:id/messages/stream?id=<messageId>
 *
 * Resumable, durable stream reader connecting to Upstash Realtime channel.
 * Uses channel.history().on(...) to replay buffered tokens and yield live deltas,
 * ensuring zero dropped tokens on reconnects or network interruptions.
 */
export const GET = async (req: Request) => {
  const { userId } = await auth();
  if (!userId) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  const { searchParams } = new URL(req.url);
  const id = searchParams.get("id");

  if (!id) {
    return new Response("Message ID is required", { status: 400 });
  }

  const isSSE = req.headers.get("accept")?.includes("text/event-stream") ?? false;
  const stream = createRealtimeStream(id, isSSE);

  return new Response(stream, { headers: getStreamHeaders(isSSE) });
};

/**
 * POST /api/conversations/:id/messages/stream
 *
 * Authenticates via Clerk, verifies conversation capability token + daily quota,
 * then streams tokens directly while mirroring to Upstash Realtime & DB in after().
 */
export const POST = async (request: Request, { params }: RouteParams) => {
  // 1. Authenticate user via Clerk
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id: conversationId } = await params;

  // 3. Parse and validate incoming payload
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
  }

  const parsed = chatStreamSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid message payload" }, { status: 400 });
  }

  const {
    content,
    conversationHistory,
    conversationToken,
    messageId,
    streamChannelId,
    skipUserPersistence,
    replaceAssistantMessageId,
    customPrompt,
  } = parsed.data;

  if (!messageId || !content) {
    return NextResponse.json({ error: "Missing messageId or content" }, { status: 400 });
  }

  // 4. Strict Preflight Verification (HMAC capability token + Redis daily quota check)
  const incomingToken = request.headers.get("x-conversation-token") || conversationToken;

  const preflight = await verifyChatPreflight({ userId, conversationId, incomingToken });

  if (!preflight.success) {
    if (preflight.error === "UNAUTHORIZED") {
      return NextResponse.json(
        { error: "Unauthorized: Missing or invalid conversation session token" },
        { status: 401 },
      );
    }
    return NextResponse.json(
      { error: "Daily query limit reached. Your quota resets at midnight UTC." },
      { status: 429 },
    );
  }

  // 5. Stream directly in POST response while mirroring to Realtime & DB in after()
  const verifiedPayload: ChatWorkflowPayload = {
    messageId,
    streamChannelId,
    conversationId,
    userId,
    documentIds: preflight.documentIds,
    content,
    conversationHistory,
    skipUserPersistence,
    replaceAssistantMessageId,
    customPrompt,
  };

  const { stream, backgroundWork } = createDirectChatStream(verifiedPayload);
  after(backgroundWork);

  return new Response(stream, { headers: getStreamHeaders(false) });
};
