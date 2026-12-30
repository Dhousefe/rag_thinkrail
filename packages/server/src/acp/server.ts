import { createInterface } from "node:readline";
import { getAgentDir, type AgentSession, createAgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { getPiRuntimeGeneration } from "../agent/piRuntime";
import { buildResourceLoader } from "../agent/extensions";
import { createPiSettings } from "../agent/packages";
import type { SkillAdmissionContext } from "../agent/skillAdmission";

export const ACP_PROTOCOL_VERSION = 2;

interface RpcRequest {
	jsonrpc: "2.0";
	id: string | number;
	method: string;
	params?: Record<string, unknown>;
}

interface RpcNotification {
	jsonrpc: "2.0";
	method: string;
	params?: Record<string, unknown>;
}

type RpcMessage = RpcRequest | RpcNotification;
type Output = NodeJS.WritableStream;

const admission: SkillAdmissionContext = {
	trusted: false,
	piResourceTrusted: false,
	acknowledged: [],
	disabled: [],
	disabledGroups: [],
	overrides: {},
};

function textContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(part): part is { type: "text"; text: string } =>
				!!part &&
				typeof part === "object" &&
				(part as { type?: unknown }).type === "text" &&
				typeof (part as { text?: unknown }).text === "string",
		)
		.map((part) => part.text)
		.join("");
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function stateUpdate(sessionId: string, state: "running" | "idle", stopReason?: string) {
	return {
		jsonrpc: "2.0",
		method: "session/update",
		params: {
			sessionId,
			update: {
				sessionUpdate: "state_update",
				state,
				...(stopReason ? { stopReason: { reason: stopReason } } : {}),
			},
		},
	};
}

export async function runAcp(
	input: NodeJS.ReadableStream = process.stdin,
	output: Output = process.stdout,
): Promise<void> {
	let initialized = false;
	let nextMessageId = 1;
	const sessions = new Map<
		string,
		{ session: AgentSession; unsubscribe: () => void; cwd: string }
	>();
	const write = (value: unknown): void => {
		output.write(`${JSON.stringify(value)}\n`);
	};
	const reply = (id: string | number, result: unknown): void =>
		write({ jsonrpc: "2.0", id, result });
	const fail = (id: string | number | null, code: number, message: string, data?: unknown): void =>
		write({
			jsonrpc: "2.0",
			id,
			error: { code, message, ...(data === undefined ? {} : { data }) },
		});
	const notify = (sessionId: string, update: Record<string, unknown>): void =>
		write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });

	const handle = async (message: unknown): Promise<void> => {
		if (
			!message ||
			typeof message !== "object" ||
			Array.isArray(message) ||
			(message as { jsonrpc?: unknown }).jsonrpc !== "2.0" ||
			typeof (message as { method?: unknown }).method !== "string"
		) {
			fail(null, -32600, "Invalid request");
			return;
		}
		const request = message as RpcMessage;
		const id = "id" in request ? request.id : undefined;
		const params = request.params ?? {};

		if (request.method === "initialize") {
			if (id === undefined) return;
			const requested = params.protocolVersion;
			if (typeof requested !== "number" || !Number.isInteger(requested)) {
				fail(id, -32602, "protocolVersion must be an integer");
				return;
			}
			if (requested < ACP_PROTOCOL_VERSION) {
				fail(id, -32022, "Unsupported protocol version", {
					requested,
					supported: [ACP_PROTOCOL_VERSION],
				});
				return;
			}
			initialized = true;
			reply(id, {
				protocolVersion: ACP_PROTOCOL_VERSION,
				agentCapabilities: { session: {} },
				agentInfo: { name: "thinkrail", title: "ThinkRail", version: "0.0.0" },
			});
			return;
		}

		if (!initialized) {
			fail(id ?? null, -32600, "Not initialized");
			return;
		}

		if (request.method === "session/new") {
			if (id === undefined || typeof params.cwd !== "string" || !params.cwd.startsWith("/")) {
				fail(id ?? null, -32602, "cwd must be an absolute path");
				return;
			}
			const cwd = params.cwd;
			try {
				const generation = await getPiRuntimeGeneration();
				const settings = createPiSettings(cwd, getAgentDir(), {
					packages: "enabled",
					projectTrusted: false,
				});
				const loader = await buildResourceLoader(
					cwd,
					settings,
					() => admission,
					generation.excludedSessionExtensionPaths,
				);
				const result = await createAgentSession({
					cwd,
					agentDir: getAgentDir(),
					modelRuntime: generation.runtime,
					settingsManager: settings,
					resourceLoader: loader,
					sessionManager: SessionManager.inMemory(cwd),
				});
				const sessionId = result.session.sessionId;
				let assistantMessageId: string | undefined;
				const unsubscribe = result.session.subscribe((event: AgentSessionEvent) => {
					if (event.type === "message_start" && event.message.role === "assistant") {
						assistantMessageId = `${sessionId}-assistant-${nextMessageId++}`;
						notify(sessionId, {
							sessionUpdate: "agent_message",
							messageId: assistantMessageId,
							content: [{ type: "text", text: textContent(event.message.content) }],
						});
					}
					if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
						if (!assistantMessageId) assistantMessageId = `${sessionId}-assistant-${nextMessageId++}`;
						notify(sessionId, {
							sessionUpdate: "agent_message_chunk",
							messageId: assistantMessageId,
							content: { type: "text", text: event.assistantMessageEvent.delta },
						});
					}
					if (event.type === "agent_start") write(stateUpdate(sessionId, "running"));
					if (event.type === "agent_settled") {
						write(stateUpdate(sessionId, "idle", event.aborted ? "cancelled" : "end_turn"));
						assistantMessageId = undefined;
					}
				});
				sessions.set(sessionId, { session: result.session, unsubscribe, cwd });
				reply(id, { sessionId, modes: [], models: [] });
			} catch (error) {
				fail(id, -32603, errorMessage(error));
			}
			return;
		}

		const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
		const entry = sessionId ? sessions.get(sessionId) : undefined;
		if (!entry || !sessionId) {
			fail(id ?? null, -32002, "Session not found", { sessionId: sessionId ?? "" });
			return;
		}

		if (request.method === "session/prompt") {
			const text = textContent(params.prompt);
			if (!text) {
				fail(id ?? null, -32602, "Prompt must contain text");
				return;
			}
			const messageId = `${sessionId}-user-${nextMessageId++}`;
			notify(sessionId, {
				sessionUpdate: "user_message",
				messageId,
				content: [{ type: "text", text }],
			});
			try {
				void entry.session.prompt(text).catch((error: unknown) => {
					notify(sessionId, {
						sessionUpdate: "notice",
						content: [{ type: "text", text: errorMessage(error) }],
					});
				});
				if (id !== undefined) reply(id, { messageId });
			} catch (error) {
				fail(id ?? null, -32603, errorMessage(error));
			}
			return;
		}

		if (request.method === "session/cancel") {
			await entry.session.abort();
			if (id !== undefined) reply(id, {});
			return;
		}
		if (request.method === "session/close") {
			await entry.session.abort();
			entry.unsubscribe();
			entry.session.dispose();
			sessions.delete(sessionId);
			if (id !== undefined) reply(id, {});
			return;
		}
		if (id !== undefined) fail(id, -32601, "Method not found");
	};

	const reader = createInterface({ input });
	for await (const line of reader) {
		if (!line.trim()) continue;
		try {
			await handle(JSON.parse(line) as unknown);
		} catch (error) {
			fail(null, -32700, errorMessage(error));
		}
	}
	for (const entry of sessions.values()) {
		entry.unsubscribe();
		await entry.session.abort();
		entry.session.dispose();
	}
}
