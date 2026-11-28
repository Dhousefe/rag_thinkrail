import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

export const EMBEDDING_MODEL = "jina-embeddings-v2-base-code";
export const EMBEDDING_DIM = 768;
export const RRF_K = 60;

export interface SearchRow {
	rowid: number;
	id: string;
	path: string;
	qualified_name?: string;
	signature?: string;
	chunk_kind?: string;
	token_estimate?: number;
	content: string;
	start_line?: number;
	end_line?: number;
	projectSlug: string;
}

export interface RankedRow extends SearchRow {
	score: number;
	ftsRank: number;
	vectorRank: number;
}

export interface SearchOptions {
	query: string;
	limit?: number;
	forceLexical?: boolean;
	embeddingsUrl?: string;
	signal?: AbortSignal;
	pathContains?: string;
}

export interface SearchOutcome {
	rows: RankedRow[];
	source: "vector" | "lexical";
	totalCandidates: number;
}

const queryEmbeddingCache = new Map<string, Float32Array>();
const MAX_CACHE_ENTRIES = 256;

export function normalizeQuery(query: string): string {
	return query
		.trim()
		.replace(/["*^:()\\]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

export function toFtsQuery(query: string, operator: "AND" | "OR" = "OR"): string {
	const terms = normalizeQuery(query).split(" ").filter(Boolean);
	return terms.length > 0 ? terms.map((term) => `"${term}"`).join(` ${operator} `) : "";
}

export function decodeVector(blob: Uint8Array | null | undefined): Float32Array {
	if (!blob || blob.byteLength < 4) return new Float32Array(0);
	const count = Math.floor(blob.byteLength / 4);
	const copy = new Uint8Array(blob);
	return new Float32Array(copy.buffer, 0, count);
}

export function cosine(a: Float32Array, b: Float32Array): number {
	if (a.length === 0 || b.length === 0 || a.length !== b.length) return 0;
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < a.length; i++) {
		const av = a[i] ?? 0;
		const bv = b[i] ?? 0;
		dot += av * bv;
		normA += av * av;
		normB += bv * bv;
	}
	if (normA === 0 || normB === 0) return 0;
	return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function rrf(ftsRank: number, vectorRank: number): number {
	const fts = ftsRank > 0 ? 1 / (RRF_K + ftsRank) : 0;
	const vector = vectorRank > 0 ? 1 / (RRF_K + vectorRank) : 0;
	return fts + vector;
}

async function embedQuery(
	query: string,
	url: string,
	signal?: AbortSignal,
): Promise<Float32Array | null> {
	const key = `${EMBEDDING_MODEL}:${EMBEDDING_DIM}:${query}`;
	const cached = queryEmbeddingCache.get(key);
	if (cached) return cached;

	try {
		const response = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ texts: [query] }),
			signal: signal ?? AbortSignal.timeout(5_000),
		});
		if (!response.ok) return null;
		const data = (await response.json()) as { embeddings?: number[][] };
		const vector = data.embeddings?.[0];
		if (!vector || vector.length !== EMBEDDING_DIM) return null;
		const embedded = new Float32Array(vector);
		if (queryEmbeddingCache.size >= MAX_CACHE_ENTRIES) {
			const oldest = queryEmbeddingCache.keys().next().value;
			if (oldest) queryEmbeddingCache.delete(oldest);
		}
		queryEmbeddingCache.set(key, embedded);
		return embedded;
	} catch {
		return null;
	}
}

function readRows(
	db: Database,
	ftsQuery: string,
	projectSlug: string,
	limit: number,
	pathPattern: string | null,
): SearchRow[] {
	const fts = db
		.query(
			`SELECT c.rowid, c.id, c.path, c.qualified_name, c.signature, c.chunk_kind,
			        c.token_estimate, c.content, c.start_line, c.end_line
			 FROM l2j_chunk_fts fts
			 JOIN l2j_chunks c ON fts.chunk_id = c.id
			 WHERE l2j_chunk_fts MATCH ?${pathPattern ? " AND c.path LIKE ?" : ""}
			 ORDER BY rank
			 LIMIT ?;`,
		)
		.all(...(pathPattern ? [ftsQuery, pathPattern, limit * 2] : [ftsQuery, limit * 2])) as Array<
		Omit<SearchRow, "projectSlug">
	>;

	return fts.map((row) => ({ ...row, projectSlug }));
}

function readLikeRows(
	db: Database,
	query: string,
	projectSlug: string,
	limit: number,
	pathPattern: string | null,
): SearchRow[] {
	const pattern = `%${normalizeQuery(query)}%`;
	const rows = db
		.query(
			`SELECT rowid, id, path, qualified_name, signature, chunk_kind,
			        token_estimate, content, start_line, end_line
			 FROM l2j_chunks
			 WHERE (content LIKE ? OR qualified_name LIKE ? OR signature LIKE ? OR path LIKE ?)${
					pathPattern ? " AND path LIKE ?" : ""
}
			 ORDER BY token_estimate DESC
			 LIMIT ?;`,
		)
		.all(
			...(pathPattern
				? [pattern, pattern, pattern, pattern, pathPattern, limit * 2]
				: [pattern, pattern, pattern, pattern, limit * 2]),
		) as Array<Omit<SearchRow, "projectSlug">>;
	return rows.map((row) => ({ ...row, projectSlug }));
}

function readVectorRows(
	db: Database,
	queryVector: Float32Array,
	projectSlug: string,
	limit: number,
	pathPattern: string | null,
): SearchRow[] {
	const rows = db
		.query(
			`SELECT c.rowid, c.id, c.path, c.qualified_name, c.signature, c.chunk_kind,
			        c.token_estimate, c.content, c.start_line, c.end_line, e.vector_blob
			 FROM l2j_embeddings_cache e
			 JOIN l2j_chunks c ON c.id = e.cache_key
			 WHERE e.dim = ?${pathPattern ? " AND c.path LIKE ?" : ""}`,
		)
		.all(...(pathPattern ? [EMBEDDING_DIM, pathPattern] : [EMBEDDING_DIM])) as Array<
		Omit<SearchRow, "projectSlug"> & { vector_blob: Uint8Array }
	>;
	const top: Array<{ row: SearchRow; similarity: number }> = [];
	for (const { vector_blob, ...row } of rows) {
		const similarity = cosine(queryVector, decodeVector(vector_blob));
		if (similarity <= 0) continue;
		const entry = { row: { ...row, projectSlug }, similarity };
		const position = top.findIndex((candidate) => candidate.similarity < similarity);
		if (position === -1) {
			if (top.length < limit) top.push(entry);
		} else {
			top.splice(position, 0, entry);
			if (top.length > limit) top.pop();
		}
	}
	return top.map((entry) => entry.row);
}

export async function searchUnified(
	dbs: ReadonlyArray<{ db: Database; projectSlug: string }>,
	options: SearchOptions,
): Promise<SearchOutcome> {
	const limit = Math.max(1, Math.min(200, options.limit ?? 40));
	const ftsQuery = toFtsQuery(options.query);
	const pathPattern = options.pathContains
		? `%${options.pathContains.replace(/^%+|%+$/g, "")}%`
		: null;

	const queryVector = options.forceLexical
		? null
		: await embedQuery(
				options.query,
				options.embeddingsUrl ?? "http://127.0.0.1:9085/api/embeddings",
				options.signal,
			);

	const ranked: RankedRow[] = [];
	let ftsAvailable = false;

	for (const { db, projectSlug } of dbs) {
		const candidateLimit = limit * 3;
		let ftsRows: SearchRow[] = [];
		try {
			if (ftsQuery) ftsRows = readRows(db, ftsQuery, projectSlug, candidateLimit, pathPattern);
		} catch {
			ftsRows = [];
		}
		if (ftsRows.length === 0) {
			ftsRows = readLikeRows(db, options.query, projectSlug, candidateLimit, pathPattern);
		} else {
			ftsAvailable = true;
		}

		let vectorRows: SearchRow[] = [];
		if (queryVector) {
			try {
				vectorRows = readVectorRows(db, queryVector, projectSlug, candidateLimit, pathPattern);
			} catch {
				vectorRows = [];
			}
		}

		const ftsRanks = new Map<number, number>();
		ftsRows.forEach((row, index) => {
			if (!ftsRanks.has(row.rowid)) ftsRanks.set(row.rowid, index + 1);
		});
		const vectorRanks = new Map<number, number>();
		vectorRows.forEach((row, index) => {
			if (!vectorRanks.has(row.rowid)) vectorRanks.set(row.rowid, index + 1);
		});

		const byRowid = new Map<number, SearchRow>();
		for (const row of [...ftsRows, ...vectorRows]) {
			if (!byRowid.has(row.rowid)) byRowid.set(row.rowid, row);
		}

		const withVector: RankedRow[] = [];
		for (const row of byRowid.values()) {
			const ftsRank = ftsRanks.get(row.rowid) ?? 0;
			const vectorRank = vectorRanks.get(row.rowid) ?? 0;
			withVector.push({
				...row,
				ftsRank,
				vectorRank,
				score: rrf(ftsRank, vectorRank),
			});
		}

		ranked.push(...withVector);
	}

	ranked.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
	return {
		rows: ranked.slice(0, limit),
		source: queryVector && ftsAvailable ? "vector" : "lexical",
		totalCandidates: ranked.length,
	};
}

export interface AtomicCursor {
	projectSlug: string;
	lastRowid: number;
	indexedAt: number;
}

export function encodeCursor(cursor: AtomicCursor): string {
	const raw = `${cursor.projectSlug}|${cursor.lastRowid}|${cursor.indexedAt}`;
	return Buffer.from(raw, "utf8").toString("base64url");
}

export function decodeCursor(value: string | undefined): AtomicCursor | null {
	if (!value) return null;
	try {
		const raw = Buffer.from(value, "base64url").toString("utf8");
		const [projectSlug, lastRowid, indexedAt] = raw.split("|");
		if (!projectSlug || !lastRowid || !indexedAt) return null;
		return {
			projectSlug,
			lastRowid: Number(lastRowid),
			indexedAt: Number(indexedAt),
		};
	} catch {
		return null;
	}
}

export function makeQueryId(): string {
	return createHash("sha256").update(`${Date.now()}-${Math.random()}`).digest("hex").slice(0, 16);
}
