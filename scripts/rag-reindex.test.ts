import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectFiles } from "./rag-reindex";

describe("RAG reindex file collection", () => {
	let root: string | undefined;

	afterEach(() => {
		if (root) rmSync(root, { recursive: true, force: true });
		root = undefined;
	});

	it("skips generated, vendored, and cache trees but keeps source files", () => {
		root = mkdtempSync(join(tmpdir(), "rag-collect-"));
		const included = join(root, "packages", "server", "src");
		mkdirSync(included, { recursive: true });
		writeFileSync(join(included, "host.ts"), "export const host = true;");

		for (const ignored of ["node_modules", ".hutch", ".astro", ".turbo", "dist", "coverage"]) {
			const directory = join(root, ignored);
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, "generated.ts"), "export const generated = true;");
		}

		expect(collectFiles(root).map((path) => path.slice(root!.length + 1))).toEqual([
			"packages/server/src/host.ts",
		]);
	});
});
