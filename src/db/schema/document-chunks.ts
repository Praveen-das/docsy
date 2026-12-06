import {
  pgTable,
  uuid,
  text,
  integer,
  vector,
  index,
} from "drizzle-orm/pg-core";
import { documents } from "./documents";

/**
 * Document chunks & embeddings table (pgvector).
 * Cascade-deletes automatically when the parent document is removed.
 */
export const documentChunks = pgTable(
  "document_chunks",
  {
    id: text("id").primaryKey(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    page: integer("page").notNull(),
    chunkIndex: integer("chunk_index").notNull(),
    textSnippet: text("text_snippet").notNull(),
    embedding: vector("embedding", { dimensions: 1024 }).notNull(),
  },
  (table) => [
    index("document_chunks_document_id_idx").on(table.documentId),
    index("document_chunks_embedding_hnsw_idx").using(
      "hnsw",
      table.embedding.op("vector_cosine_ops")
    ),
  ]
);

export type DocumentChunkRecord = typeof documentChunks.$inferSelect;
export type NewDocumentChunk = typeof documentChunks.$inferInsert;
