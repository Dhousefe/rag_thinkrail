import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(__dirname, "..");
const home = process.env.USERPROFILE || process.env.HOME || "";

const EMBEDDINGS_URL = process.env.EMBEDDINGS_URL || "http://127.0.0.1:9085/api/embeddings";
const EMBEDDING_MODEL = "jina-embeddings-v2-base-code";
const EMBEDDING_DIM = 768;
const EMBEDDING_BATCH = Math.max(1, Number(process.env.HERMES_EMBEDDING_BATCH || "256"));
const EMBEDDING_TEXT_CHARS = Math.max(1, Number(process.env.HERMES_EMBEDDING_TEXT_CHARS || "512"));
let SKIP_EMBEDDINGS = process.env.HERMES_SKIP_EMBEDDINGS === "1";

async function embedTexts(texts: string[]): Promise<number[][]> {
	try {
		const res = await fetch(EMBEDDINGS_URL, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ texts }),
			signal: AbortSignal.timeout(180_000),
		});
		if (!res.ok) {
			throw new Error(`HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
		}
		const data = (await res.json()) as { embeddings?: number[][] };
		const vectors = data.embeddings;
		if (!Array.isArray(vectors) || vectors.length !== texts.length) {
			throw new Error(`esperava ${texts.length} vetores, recebeu ${vectors?.length ?? 0}`);
		}
		for (const vector of vectors) {
			if (vector.length !== EMBEDDING_DIM) {
				throw new Error(
					`dimensão ${vector.length} != ${EMBEDDING_DIM} (${EMBEDDING_MODEL}); reindexe com o contrato atual`,
				);
			}
		}
		return vectors;
	} catch (err) {
		throw new Error(`Jina embeddings indisponível em ${EMBEDDINGS_URL}: ${String(err)}`);
	}
}

function resolveProjectSlug(explicit?: string): string {
	if (explicit?.trim()) return explicit.trim();
	if (process.env.HERMES_PROJECT?.trim()) return process.env.HERMES_PROJECT.trim();

	const activeFile = join(home, ".hermes", "active_projects.json");
	try {
		const active = JSON.parse(readFileSync(activeFile, "utf8")) as { activeSlugs?: unknown };
		const firstActive = Array.isArray(active.activeSlugs)
			? active.activeSlugs.find(
					(slug): slug is string => typeof slug === "string" && slug.trim().length > 0,
				)
			: undefined;
		if (firstActive) return firstActive.trim();
	} catch {}

	return "project-thinkrail";
}

export interface ExtractedSymbol {
	id: string;
	kind: string;
	qualifiedName: string;
	signature: string;
	startLine: number;
	endLine: number;
}

function extractSymbols(filePath: string, content: string, fileId: string): ExtractedSymbol[] {
	const ext = extname(filePath).toLowerCase();
	if (![".ts", ".tsx", ".js", ".jsx"].includes(ext)) return [];
	const source = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
	const symbols: ExtractedSymbol[] = [];
	const visit = (node: ts.Node, parentName = "") => {
		let name: string | undefined;
		let kind = "";
		if (
			ts.isClassDeclaration(node) ||
			ts.isInterfaceDeclaration(node) ||
			ts.isEnumDeclaration(node) ||
			ts.isFunctionDeclaration(node)
		) {
			name = node.name?.getText(source);
			kind = ts.SyntaxKind[node.kind].replace("Declaration", "").toLowerCase();
		}
		if (name && kind) {
			const qualifiedName = parentName ? `${parentName}.${name}` : name;
			const start = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
			const end = source.getLineAndCharacterOfPosition(node.end).line + 1;
			symbols.push({
				id: sha256(`${fileId}|${qualifiedName}|${start}`),
				kind,
				qualifiedName,
				signature: node.getText(source).split("\\n", 1)[0] ?? name,
				startLine: start,
				endLine: end,
			});
			parentName = qualifiedName;
		}
		ts.forEachChild(node, (child) => visit(child, parentName));
	};
	visit(source);
	return symbols;
}

const SUPPORTED_EXTS = new Set([
	".ts",
	".tsx",
	".js",
	".jsx",
	".kt",
	".java",
	".md",
	".json",
	".rs",
	".go",
	".py",
	".c",
	".cpp",
	".h",
	".cs",
	".sql",
]);

const IGNORED_DIRS = new Set([
	"node_modules",
	".git",
	".hutch",
	".astro",
	".turbo",
	".next",
	".nuxt",
	".svelte-kit",
	".vite",
	".parcel-cache",
	".cache",
	".gradle",
	".idea",
	".vscode",
	"dist",
	"build",
	"coverage",
	"out",
	"target",
]);

function sha256(content: Buffer | string): string {
	return createHash("sha256").update(content).digest("hex");
}

export function collectFiles(dir: string, fileList: string[] = []): string[] {
	if (!existsSync(dir)) return fileList;
	const entries = readdirSync(dir, { withFileTypes: true });
	for (const entry of entries) {
		if (entry.isDirectory()) {
			if (!IGNORED_DIRS.has(entry.name)) {
				collectFiles(join(dir, entry.name), fileList);
			}
		} else if (entry.isFile()) {
			const ext = extname(entry.name).toLowerCase();
			if (SUPPORTED_EXTS.has(ext)) {
				fileList.push(join(dir, entry.name));
			}
		}
	}
	return fileList;
}

export interface ReindexOptions {
	projectSlug?: string | undefined;
	dbPath?: string | undefined;
	workspaceRoot?: string | undefined;
	targetPaths?: string[] | undefined;
}

export async function runIncrementalReindex(options: ReindexOptions = {}) {
	const projectSlug = resolveProjectSlug(options.projectSlug);
	const workspaceRoot =
		options.workspaceRoot || process.env.HERMES_WORKSPACE_ROOT || DEFAULT_REPO_ROOT;
	const dbPath = options.dbPath || join(home, ".hermes", "projects", projectSlug, "hermes.db");
	const targetPaths =
		options.targetPaths && options.targetPaths.length > 0
			? options.targetPaths
			: ["scripts", "apps", "packages", "src"];

	console.log("============================================================");
	console.log(" [RAG] Reindexação Incremental Inteligente (Hermes RAG)");
	console.log("============================================================");
	console.log(` Projeto   : ${projectSlug}`);
	console.log(` Banco     : ${dbPath}`);
	console.log(` Raiz      : ${workspaceRoot}`);
	console.log(` Alvos     : ${targetPaths.join(", ")}`);
	console.log("============================================================\n");

	const dbDir = dirname(dbPath);
	if (!existsSync(dbDir)) {
		const { mkdirSync } = await import("node:fs");
		mkdirSync(dbDir, { recursive: true });
	}

	const db = new Database(dbPath);
	db.run("PRAGMA journal_mode = WAL;");
	db.run("PRAGMA synchronous = NORMAL;");
	db.run("PRAGMA busy_timeout = 30000;");
	db.run("PRAGMA foreign_keys = OFF;");

	// Garante schema inicial caso seja um banco novo
	db.run(`
		CREATE TABLE IF NOT EXISTS l2j_files (
			id TEXT PRIMARY KEY,
			project_name TEXT NOT NULL,
			path TEXT NOT NULL,
			sha256 TEXT NOT NULL,
			mtime_ms INTEGER NOT NULL,
			indexed_at INTEGER NOT NULL
		);
	`);
	db.run(`
		CREATE TABLE IF NOT EXISTS l2j_symbols (
			id TEXT PRIMARY KEY,
			file_id TEXT NOT NULL,
			project_name TEXT NOT NULL,
			path TEXT NOT NULL,
			symbol_kind TEXT NOT NULL,
			package_name TEXT,
			qualified_name TEXT NOT NULL,
			simple_name TEXT NOT NULL,
			signature TEXT,
			start_line INTEGER,
			end_line INTEGER,
			token_estimate INTEGER,
			ast_fingerprint TEXT,
			created_at INTEGER NOT NULL
		);
	`);
	db.run(`
		CREATE TABLE IF NOT EXISTS l2j_chunks (
			id TEXT PRIMARY KEY,
			file_id TEXT NOT NULL,
			symbol_id TEXT,
			project_name TEXT NOT NULL,
			path TEXT NOT NULL,
			chunk_kind TEXT NOT NULL,
			package_name TEXT,
			qualified_name TEXT NOT NULL,
			signature TEXT,
			content TEXT NOT NULL,
			keywords TEXT,
			start_line INTEGER,
			end_line INTEGER,
			token_estimate INTEGER,
			embedding_model TEXT,
			embedding_dim INTEGER,
			created_at INTEGER NOT NULL
		);
	`);
	db.run(`
		CREATE VIRTUAL TABLE IF NOT EXISTS l2j_chunk_fts USING fts5(
			chunk_id UNINDEXED,
			project_name UNINDEXED,
			file_id UNINDEXED,
			path UNINDEXED,
			qualified_name,
			signature,
			content,
			keywords,
			tokenize = 'porter unicode61'
		);
	`);
	db.run(`
		CREATE TABLE IF NOT EXISTS l2j_embeddings_cache (
			rowid INTEGER PRIMARY KEY,
			cache_key TEXT,
			model TEXT,
			dim INTEGER,
			vector_blob BLOB,
			created_at INTEGER
		);
	`);
	try {
		db.run(
			`CREATE UNIQUE INDEX IF NOT EXISTS l2j_embeddings_cache_key ON l2j_embeddings_cache(cache_key);`,
		);
	} catch {
		console.warn(
			" [AVISO] Não foi possível criar índice único em l2j_embeddings_cache.cache_key; usando substituição por chave.",
		);
	}

	const incompatibleCache = db
		.query(
			"SELECT DISTINCT model, dim FROM l2j_embeddings_cache WHERE cache_key IS NOT NULL LIMIT 5;",
		)
		.all() as Array<{ model: string; dim: number }>;
	const staleContract = incompatibleCache.find(
		(row) => row.model !== EMBEDDING_MODEL || row.dim !== EMBEDDING_DIM,
	);
	if (staleContract) {
		throw new Error(
			`Contrato de embedding incompatível no cache (${staleContract.model}/${staleContract.dim}). ` +
				`Esperado ${EMBEDDING_MODEL}/${EMBEDDING_DIM}. Recrie o índice antes de reindexar.`,
		);
	}

	const deleteFtsStmt = db.prepare("DELETE FROM l2j_chunk_fts WHERE file_id = ?;");
	const deleteChunksStmt = db.prepare("DELETE FROM l2j_chunks WHERE file_id = ?;");
	const deleteSymbolsStmt = db.prepare("DELETE FROM l2j_symbols WHERE file_id = ?;");
	const deleteFileStmt = db.prepare("DELETE FROM l2j_files WHERE id = ?;");

	const insertFileStmt = db.prepare(`
		INSERT OR REPLACE INTO l2j_files(id, project_name, path, sha256, mtime_ms, indexed_at)
		VALUES (?, ?, ?, ?, ?, ?);
	`);

	const insertChunkStmt = db.prepare(`
		INSERT OR REPLACE INTO l2j_chunks(id, file_id, symbol_id, project_name, path, chunk_kind, package_name, qualified_name, signature, content, keywords, start_line, end_line, token_estimate, embedding_model, embedding_dim, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
	`);

	const insertFtsStmt = db.prepare(`
		INSERT INTO l2j_chunk_fts(chunk_id, project_name, file_id, path, qualified_name, signature, content, keywords)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?);
	`);

	const insertSymbolStmt = db.prepare(`
		INSERT OR REPLACE INTO l2j_symbols(id, file_id, project_name, path, symbol_kind, package_name, qualified_name, simple_name, signature, start_line, end_line, token_estimate, ast_fingerprint, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
	`);

	const oldChunkIdsStmt = db.query("SELECT id FROM l2j_chunks WHERE file_id = ?;");
	const deleteEmbeddingStmt = db.prepare("DELETE FROM l2j_embeddings_cache WHERE cache_key = ?;");
	const insertEmbeddingStmt = db.prepare(`
		INSERT OR REPLACE INTO l2j_embeddings_cache(cache_key, model, dim, vector_blob, created_at)
		VALUES (?, ?, ?, ?, ?);
	`);

	// Pré-carrega todos os arquivos indexados do projeto em memória para eliminar I/O concorrente de leitura
	const existingFilesQuery = db.query(
		"SELECT id, path, sha256, mtime_ms FROM l2j_files WHERE project_name = ?;",
	);
	const existingRows = existingFilesQuery.all(projectSlug) as Array<{
		id: string;
		path: string;
		sha256: string;
		mtime_ms: number;
	}>;
	const existingFilesMap = new Map<string, { id: string; sha256: string; mtime_ms: number }>();
	for (const row of existingRows) {
		existingFilesMap.set(row.path, row);
	}
	// Coleta todos os arquivos de todos os alvos primeiro para saber a contagem total exata
	const allFiles: string[] = [];
	for (const target of targetPaths) {
		const fullTarget = resolve(workspaceRoot, target);
		if (!existsSync(fullTarget)) continue;
		const isDir = statSync(fullTarget, { throwIfNoEntry: false })?.isDirectory();
		if (isDir) {
			collectFiles(fullTarget, allFiles);
		} else {
			allFiles.push(fullTarget);
		}
	}

	// Se nenhum arquivo foi coletado com os alvos padrão, varre a raiz do workspace
	if (allFiles.length === 0) {
		collectFiles(workspaceRoot, allFiles);
	}

	const uniqueFiles = Array.from(new Set(allFiles));
	const totalFiles = uniqueFiles.length;

	console.log(`[INFO] Total de arquivos elegíveis detectados: ${totalFiles}`);

	let skipped = 0;
	let indexed = 0;
	let chunksTotal = 0;
	let processed = 0;
	let lastProgressEmitTime = 0;
	let embeddedTotal = 0;
	let embeddingBatches = 0;
	const pendingEmbeddings: Array<{ key: string; text: string }> = [];

	const storeEmbeddings = (entries: Array<{ key: string; vector: number[] }>) => {
		const now = Date.now();
		for (const entry of entries) {
			const f32 = new Float32Array(entry.vector);
			insertEmbeddingStmt.run(entry.key, EMBEDDING_MODEL, f32.length, Buffer.from(f32.buffer), now);
		}
		embeddedTotal += entries.length;
	};

	const flushEmbeddings = async () => {
		if (SKIP_EMBEDDINGS || pendingEmbeddings.length === 0) return;
		const batch = pendingEmbeddings.splice(0, EMBEDDING_BATCH);
		const vectors = await embedTexts(batch.map((entry) => entry.text));
		storeEmbeddings(
			batch.map((entry, index) => {
				const vector = vectors[index];
				if (!vector) throw new Error(`vetor Jina ausente no índice ${index}`);
				return { key: entry.key, vector };
			}),
		);
		embeddingBatches++;
		console.log(
			` [embedding] lote ${embeddingBatches}: ${batch.length} vetores (total=${embeddedTotal})`,
		);
	};

	for (const filePath of uniqueFiles) {
		processed++;
		const relPath = relative(workspaceRoot, filePath) || filePath;

		if (!existsSync(filePath)) continue;
		const stats = statSync(filePath);
		const mtime = Math.floor(stats.mtimeMs);
		const content = readFileSync(filePath);
		const hash = sha256(content);

		const existingEntry = existingFilesMap.get(filePath);
		const isUnchanged =
			existingEntry && existingEntry.sha256 === hash && existingEntry.mtime_ms === mtime;

		if (isUnchanged) {
			skipped++;
			// Throttling inteligente: só emite PROGRESS para arquivos inalterados a cada 25 itens ou a cada 150ms
			const now = Date.now();
			if (processed === totalFiles || processed % 25 === 0 || now - lastProgressEmitTime >= 150) {
				lastProgressEmitTime = now;
				console.log(`PROGRESS:${processed}:${totalFiles}:${relPath}`);
			}
			continue;
		}

		// Arquivo alterado ou novo: emite PROGRESS imediatamente
		lastProgressEmitTime = Date.now();
		console.log(`PROGRESS:${processed}:${totalFiles}:${relPath}`);

		const fileId = existingEntry ? existingEntry.id : sha256(`${projectSlug}|${filePath}`);
		const fileEmbeddings: Array<{ key: string; text: string }> = [];

		const indexFileTx = db.transaction(() => {
			if (existingEntry) {
				const oldChunkIds = (oldChunkIdsStmt.all(existingEntry.id) as Array<{ id: string }>).map(
					(row) => row.id,
				);
				for (const chunkId of oldChunkIds) {
					try {
						deleteEmbeddingStmt.run(chunkId);
					} catch {}
				}
				try {
					deleteFtsStmt.run(existingEntry.id);
				} catch {}
				try {
					deleteChunksStmt.run(existingEntry.id);
				} catch {}
				try {
					deleteSymbolsStmt.run(existingEntry.id);
				} catch {}
				deleteFileStmt.run(existingEntry.id);
			}

			const now = Date.now();
			const textContent = content.toString("utf-8");
			insertFileStmt.run(fileId, projectSlug, filePath, hash, mtime, now);

			for (const symbol of extractSymbols(filePath, textContent, fileId)) {
				insertSymbolStmt.run(
					symbol.id,
					fileId,
					projectSlug,
					filePath,
					symbol.kind,
					"",
					symbol.qualifiedName,
					symbol.qualifiedName.split(".").pop() || symbol.qualifiedName,
					symbol.signature,
					symbol.startLine,
					symbol.endLine,
					Math.ceil(symbol.signature.length / 4),
					sha256(symbol.signature),
					now,
				);
			}

			// Chunking baseado em quebras de bloco de até 60 linhas
			const lines = textContent.split(/\r?\n/);
			const chunkSize = 60;
			let chunkIdx = 0;

			for (let i = 0; i < lines.length; i += chunkSize) {
				const chunkLines = lines.slice(i, i + chunkSize);
				const chunkText = chunkLines.join("\n");
				if (chunkText.trim().length === 0) continue;

				const chunkSeed = `chunk:${i}:${chunkText.length}`;
				const chunkId = sha256(`${projectSlug}|${filePath}|${chunkSeed}`);
				const keywords = [
					extname(filePath).replace(".", ""),
					filePath.split(/[\\/]/).pop() || "",
				].join(" ");

				insertChunkStmt.run(
					chunkId,
					fileId,
					null,
					projectSlug,
					filePath,
					"block",
					"",
					filePath,
					"",
					chunkText,
					keywords,
					i + 1,
					Math.min(i + chunkSize, lines.length),
					Math.ceil(chunkText.length / 4),
					"jina-embeddings-v2-base-code",
					768,
					now,
				);

				insertFtsStmt.run(
					chunkId,
					projectSlug,
					fileId,
					filePath,
					filePath,
					"",
					chunkText,
					keywords,
				);

				fileEmbeddings.push({ key: chunkId, text: chunkText.slice(0, EMBEDDING_TEXT_CHARS) });
				chunkIdx++;
				chunksTotal++;
			}
			return chunkIdx;
		});

		let fileChunks = 0;
		let attempts = 0;
		while (attempts < 9) {
			try {
				fileEmbeddings.length = 0;
				fileChunks = indexFileTx();
				break;
			} catch (err) {
				const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
				const isBusy =
					code === "SQLITE_BUSY" ||
					code === "ERR_SQLITE_BUSY" ||
					/database is locked/i.test(String(err));
				if (isBusy && attempts < 8) {
					attempts++;
					// Backoff exponencial com jitter para absorver escritores concorrentes
					const waitMs = 100 * 2 ** (attempts - 1) + Math.floor(Math.random() * 100);
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
					continue;
				}
				throw err;
			}
		}
		pendingEmbeddings.push(...fileEmbeddings);
		if (pendingEmbeddings.length >= EMBEDDING_BATCH) {
			await flushEmbeddings();
		}
		indexed++;
		console.log(` [indexed] ${relPath} (chunks=${fileChunks})`);
	}

	await flushEmbeddings();

	if (!SKIP_EMBEDDINGS) {
		const missing = db
			.query(
				`SELECT c.id, substr(c.content, 1, ?) AS text
				 FROM l2j_chunks c
				 WHERE c.project_name = ?
				   AND NOT EXISTS (SELECT 1 FROM l2j_embeddings_cache e WHERE e.cache_key = c.id)
				 ORDER BY c.id;`,
			)
			.all(EMBEDDING_TEXT_CHARS, projectSlug) as Array<{ id: string; text: string }>;
		console.log(` [embedding] Backfill: ${missing.length} chunks sem vetor`);
		for (let i = 0; i < missing.length; i += EMBEDDING_BATCH) {
			const batch = missing.slice(i, i + EMBEDDING_BATCH);
			const vectors = await embedTexts(batch.map((entry) => entry.text));
			storeEmbeddings(
				batch.map((entry, index) => {
					const vector = vectors[index];
					if (!vector) throw new Error(`vetor Jina ausente no índice ${index}`);
					return { key: entry.id, vector };
				}),
			);
			embeddingBatches++;
			if (embeddingBatches % 5 === 0 || i + batch.length === missing.length) {
				console.log(` [embedding] lote ${embeddingBatches}: total=${embeddedTotal}`);
			}
		}
	}

	console.log("\n============================================================");
	console.log(` [done] Arquivos indexados: ${indexed}`);
	console.log(`        Arquivos inalterados pulados: ${skipped}`);
	console.log(`        Novos chunks gerados: ${chunksTotal}`);
	console.log(`        Embeddings Jina gerados: ${embeddedTotal}`);
	console.log("============================================================\n");

	try {
		db.run("PRAGMA wal_checkpoint(PASSIVE);");
	} catch {}
	db.close();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	const opts: ReindexOptions = {};
	const targets: string[] = [];

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (!arg) continue;
		if (arg === "--project" && args[i + 1]) {
			const val = args[++i];
			if (val) opts.projectSlug = val;
		} else if (arg === "--db" && args[i + 1]) {
			const val = args[++i];
			if (val) opts.dbPath = val;
		} else if (arg === "--workspace" && args[i + 1]) {
			const val = args[++i];
			if (val) opts.workspaceRoot = val;
		} else if (arg === "--no-embeddings") {
			SKIP_EMBEDDINGS = true;
		} else if (!arg.startsWith("--")) {
			targets.push(arg);
		}
	}
	if (targets.length > 0) {
		opts.targetPaths = targets;
	}

	runIncrementalReindex(opts).catch((err) => {
		console.error(`[X] Reindexação falhou: ${String(err)}`);
		process.exitCode = 1;
	});
}
