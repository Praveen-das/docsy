import { asc, cosineDistance, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { documentChunks } from "@/db/schema";

export interface VectorMetadata {
  documentId: string;
  page: number;
  chunkIndex: number;
  textSnippet: string;
}

export interface VectorRecord {
  id: string;
  values: number[];
  metadata: VectorMetadata;
}

/**
 * Upsert chunk vectors into PostgreSQL (`document_chunks`) in batches.
 * Uses `onConflictDoUpdate` on chunk ID so workflow retries are idempotent.
 */
export async function upsertVectors(
  documentId: string,
  vectors: VectorRecord[]
): Promise<void> {
  if (vectors.length === 0) return;

  const BATCH_SIZE = 100;
  for (let i = 0; i < vectors.length; i += BATCH_SIZE) {
    const batch = vectors.slice(i, i + BATCH_SIZE).map((v) => ({
      id: v.id,
      documentId,
      page: v.metadata.page,
      chunkIndex: v.metadata.chunkIndex,
      textSnippet: v.metadata.textSnippet,
      embedding: v.values,
    }));

    await db
      .insert(documentChunks)
      .values(batch)
      .onConflictDoUpdate({
        target: documentChunks.id,
        set: {
          page: sql`excluded.page`,
          chunkIndex: sql`excluded.chunk_index`,
          textSnippet: sql`excluded.text_snippet`,
          embedding: sql`excluded.embedding`,
        },
      });
  }
}

/**
 * Query top-K most similar chunks within a single document using cosine similarity.
 * Relies on DB-level `hnsw.iterative_scan = relaxed_order` so document-scoped filters
 * never under-return without paying per-query BEGIN/SET LOCAL/COMMIT roundtrips.
 */
export async function queryVectors(
  documentId: string,
  queryVector: number[],
  topK = 5
): Promise<
  Array<{
    id: string;
    score: number;
    metadata: VectorMetadata;
  }>
> {
  const distance = cosineDistance(documentChunks.embedding, queryVector);

  const rows = await db
    .select({
      id: documentChunks.id,
      page: documentChunks.page,
      chunkIndex: documentChunks.chunkIndex,
      textSnippet: documentChunks.textSnippet,
      distance,
    })
    .from(documentChunks)
    .where(eq(documentChunks.documentId, documentId))
    .orderBy(asc(distance))
    .limit(topK);

  return rows.map((row) => ({
    id: row.id,
    score: Math.max(0, 1 - Number(row.distance ?? 1)),
    metadata: {
      documentId,
      page: row.page,
      chunkIndex: row.chunkIndex,
      textSnippet: row.textSnippet,
    },
  }));
}

/**
 * Delete all vectors for a specific document.
 * (Also cascade-deleted automatically when the document row is removed.)
 */
export async function deleteDocumentVectors(documentId: string): Promise<void> {
  await db.delete(documentChunks).where(eq(documentChunks.documentId, documentId));
}
