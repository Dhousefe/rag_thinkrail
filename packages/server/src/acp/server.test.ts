import { PassThrough } from "node:stream";
import { describe, expect, test } from "bun:test";
import { runAcp } from "./server";

function line(message: unknown): string {
	return `${JSON.stringify(message)}\n`;
}

async function run(messages: unknown[]): Promise<unknown[]> {
	const input = new PassThrough();
	const chunks: Buffer[] = [];
	const output = new PassThrough();
	output.on("data", (chunk: Buffer) => chunks.push(chunk));
	const execution = runAcp(input, output);
	for (const message of messages) input.write(line(message));
	input.end();
	await execution;
	return Buffer.concat(chunks)
		.toString("utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((value) => JSON.parse(value));
}

describe("ACP stdio adapter", () => {
	test("negotiates ACP v2 and emits only JSON-RPC", async () => {
		const messages = await run([
			{
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: { protocolVersion: 2, capabilities: {}, clientInfo: { name: "test", version: "1" } },
			},
		]);

		expect(messages).toEqual([
			{
				jsonrpc: "2.0",
				id: 1,
				result: {
					protocolVersion: 2,
					agentCapabilities: { session: {} },
					agentInfo: { name: "thinkrail", title: "ThinkRail", version: "0.0.0" },
				},
			},
		]);
	});

	test("rejects requests before initialization and unsupported versions", async () => {
		const messages = await run([
			{ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/tmp" } },
			{ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: 1 } },
		]);

		expect(messages).toEqual([
			{ jsonrpc: "2.0", id: 1, error: { code: -32600, message: "Not initialized" } },
			{
				jsonrpc: "2.0",
				id: 2,
				error: {
					code: -32022,
					message: "Unsupported protocol version",
					data: { requested: 1, supported: [2] },
				},
			},
		]);
	});

	test("rejects non-absolute session cwd without starting pi", async () => {
		const messages = await run([
			{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 2 } },
			{ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "relative" } },
		]);

		expect(messages[1]).toEqual({
			jsonrpc: "2.0",
			id: 2,
			error: { code: -32602, message: "cwd must be an absolute path" },
		});
	});
});
