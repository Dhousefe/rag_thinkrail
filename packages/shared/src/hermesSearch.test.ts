import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import {
	cosine,
	decodeCursor,
	decodeVector,
	encodeCursor,
	normalizeQuery,
	RRF_K,
	rrf,
	searchUnified,
	toFtsQuery,
} from "./hermesSearch";

function fixtureDb(): Database {
	const db = new Database(":memory:");
	db.run(`CREATE TABLE l2j_chunks (
		rowid INTEGER PRIMARY KEY,
		id TEXT NOT NULL,
		path TEXT NOT NULL,
		qualified_name TEXT,
		signature TEXT,
		chunk_kind TEXT,
		token_estimate INTEGER,
		content TEXT NOT NULL,
		start_line INTEGER,
		end_line INTEGER
	)`);
	db.run(`CREATE TABLE l2j_embeddings_cache (
		rowid INTEGER PRIMARY KEY,
		cache_key TEXT,
		model TEXT,
		dim INTEGER,
		vector_blob BLOB,
		created_at INTEGER
	)`);
	db.run(`CREATE VIRTUAL TABLE l2j_chunk_fts USING fts5(
		chunk_id UNINDEXED,
		project_name UNINDEXED,
		file_id UNINDEXED,
		path UNINDEXED,
		qualified_name,
		signature,
		content,
		keywords,
		tokenize = 'porter unicode61'
	)`);

	const chunks: Array<[string, string, string, string, number, string]> = [
		[
			"a",
			"apps/web/src/panels/NeuralCorePanel.tsx",
			"NeuralCorePanel",
			"class",
			120,
			"painel do grafo vetorial",
		],
		[
			"b",
			"packages/server/src/host/hermes.ts",
			"getHermesVectorGraph",
			"function",
			90,
			"grafo vetorial hermes",
		],
		[
			"c",
			"packages/contracts/src/hermes.ts",
			"HermesVectorNode",
			"interface",
			40,
			"contrato do nó",
		],
	];
	for (const [id, path, name, kind, tokens, content] of chunks) {
		db.run(
			`INSERT INTO l2j_chunks (id, path, qualified_name, signature, chunk_kind, token_estimate, content, start_line, end_line)
			 VALUES (?, ?, ?, ?, ?, ?, ?, 1, 20)`,
			[id, path, name, `${name}()`, kind, tokens, content],
		);
	}
	const rows = db.query("SELECT rowid, id FROM l2j_chunks").all() as Array<{
		rowid: number;
		id: string;
	}>;
	for (const row of rows) {
		db.run(
			`INSERT INTO l2j_chunk_fts (chunk_id, project_name, file_id, path, qualified_name, signature, content, keywords)
			 VALUES (?, 'p', 'f', ?, ?, ?, ?, '')`,
			[row.id, row.id, row.id, row.id, row.id],
		);
		db.run(
			"INSERT INTO l2j_embeddings_cache (rowid, cache_key, model, dim, vector_blob, created_at) VALUES (?, ?, ?, ?, ?, 0)",
			[row.rowid, `k-${row.id}`, "m", 2, new Uint8Array(new Float32Array([1, 0]).buffer)],
		);
	}
	return db;
}

describe("hermesSearch — motor atômico", () => {
	it("normaliza a query e monta FTS sem operadores perigosos", () => {
		expect(normalizeQuery('  "grafo"* vetorial:  ')).toBe("grafo vetorial");
		expect(toFtsQuery('"grafo"* vetorial:')).toBe('"grafo" OR "vetorial"');
		expect(toFtsQuery("grafo vetorial", "AND")).toBe('"grafo" AND "vetorial"');
	});

	it("decodifica vetores e calcula cosine estável", () => {
		const vector = decodeVector(new Uint8Array(new Float32Array([3, 4]).buffer));
		expect(Array.from(vector)).toEqual([3, 4]);
		expect(cosine(new Float32Array([1, 0]), new Float32Array([1, 0]))).toBeCloseTo(1);
		expect(cosine(new Float32Array([1, 0]), new Float32Array([0, 1]))).toBeCloseTo(0);
	});

	it("aplica RRF com o mesmo K do MCP", () => {
		expect(rrf(1, 2)).toBeCloseTo(1 / (RRF_K + 1) + 1 / (RRF_K + 2));
		expect(rrf(0, 0)).toBe(0);
	});

	it("codifica e decodifica cursor opaco com slug, rowid e indexedAt", () => {
		const encoded = encodeCursor({ projectSlug: "rag_thinkrail", lastRowid: 42, indexedAt: 1700 });
		expect(decodeCursor(encoded)).toEqual({
			projectSlug: "rag_thinkrail",
			lastRowid: 42,
			indexedAt: 1700,
		});
		expect(decodeCursor("invalido")).toBeNull();
	});

	it("ranqueia com FTS em modo lexical sem consultar embeddings", async () => {
		const db = fixtureDb();
		try {
			const outcome = await searchUnified([{ db, projectSlug: "rag_thinkrail" }], {
				query: "grafo vetorial",
				limit: 5,
				forceLexical: true,
			});
			expect(outcome.source).toBe("lexical");
			expect(outcome.rows.length).toBeGreaterThan(0);
			expect(outcome.rows[0]?.qualified_name).toBeTruthy();
		} finally {
			db.close();
		}
	});
});
