import { useEffect, useMemo, useRef, useState } from "react";
import { selectActiveWorkspace, useAppStore } from "@/store";
import type { NeuralActivityState, NeuralTelemetryState } from "./types";

const RAG_TOOLS = new Set([
	"code_search",
	"ast_predict_context",
	"ast_skeleton_tree",
	"ast_impact",
	"memory_search",
	"cindy_search",
	"spec_grep",
]);

function resolveToolName(raw: string): string {
	if (!raw.startsWith("mcp__")) return raw;
	const parts = raw.slice(5).split("__");
	return parts.slice(1).join("__") || parts[0] || raw;
}

export function useNeuralCoreState() {
	const activeWorkspace = useAppStore(selectActiveWorkspace);
	const mcpMetrics = useAppStore((s) => s.mcpTelemetry.metrics);
	const activeCalls = useAppStore((s) => s.mcpTelemetry.activeCalls);
	const connectionStatus = useAppStore((s) => s.status);

	const lastMetricCountRef = useRef(mcpMetrics.length);
	const [pulseKey, setPulseKey] = useState(0);

	// Detecta atividade geral do ThinkRail
	// Detecta atividade geral do ThinkRail e consultas RAG do Hermes MCP
	const state: NeuralTelemetryState = useMemo(() => {
		let activity: NeuralActivityState = "idle";
		let intensity = 0.0;
		let activeToolName: string | undefined;
		let activeRagQuery: string | undefined;
		let activeRagToolName: string | undefined;
		let isRagSearching = false;
		let toolArgs: any;

		const runningCallKeys = Object.keys(activeCalls);
		if (runningCallKeys.length > 0) {
			const firstKey = runningCallKeys[0];
			if (firstKey && activeCalls[firstKey]) {
				activity = "tool_exec";
				intensity = 1.0;
				activeToolName = resolveToolName(activeCalls[firstKey].toolName);
				toolArgs = activeCalls[firstKey].args;
			}
		} else if (mcpMetrics.length > 0) {
			const latest = mcpMetrics[mcpMetrics.length - 1];
			if (latest) {
				const age = Date.now() - (latest.startedAt || 0);
				if (age < 5000) {
					activity = latest.status === "error" ? "error" : "tool_exec";
					intensity = Math.max(0.2, 1.0 - age / 5000);
					activeToolName = resolveToolName(latest.tool || latest.toolName || "");
					toolArgs = latest.args;
				}
			}
		}

		let activeChatTool: "read" | "edit" | "write" | "ast" | "rag" | undefined;
		let activeChatFilePath: string | undefined;
		let activeChatPivotClass: string | undefined;

		// Extrai ferramentas de código do chat (read, edit, write, ast, rag) e identifica o arquivo/classe pivô
		if (activeToolName) {
			const toolName = activeToolName.toLowerCase().trim();
			if (toolName === "read" || toolName.endsWith(":read")) {
				activeChatTool = "read";
			} else if (toolName === "edit" || toolName.endsWith(":edit")) {
				activeChatTool = "edit";
			} else if (toolName === "write" || toolName.endsWith(":write")) {
				activeChatTool = "write";
			} else if (toolName.startsWith("ast_")) {
				activeChatTool = "ast";
			} else if (toolName === "code_search" || toolName === "cindy_search") {
				activeChatTool = "rag";
			}

			if (toolArgs && typeof toolArgs === "object") {
				const rawPath = (toolArgs.path || toolArgs.file || toolArgs.target_path) as
					| string
					| undefined;
				if (rawPath && typeof rawPath === "string") {
					activeChatFilePath = rawPath.replace(/\\/g, "/");
					const fileName = activeChatFilePath.split("/").pop() || "";
					activeChatPivotClass = fileName.replace(/\.[^.]+$/, "");
				}

				const rawTarget = (toolArgs.target || toolArgs.symbol || toolArgs.target_path) as
					| string
					| undefined;
				if (rawTarget && typeof rawTarget === "string") {
					const cleanTarget = rawTarget.trim();
					if (cleanTarget.includes("/") || cleanTarget.includes("\\")) {
						const norm = cleanTarget.replace(/\\/g, "/");
						activeChatFilePath = activeChatFilePath || norm;
						const fileName = norm.split("/").pop() || "";
						activeChatPivotClass = fileName.replace(/\.[^.]+$/, "");
					} else if (/^[A-Za-z0-9_]+$/.test(cleanTarget)) {
						activeChatPivotClass = cleanTarget;
					}
				}
			}
		}

		// Extrai query/símbolo se for ferramenta RAG do Hermes ou Cindy
		if (activeToolName) {
			const toolName = activeToolName.toLowerCase();
			if (RAG_TOOLS.has(toolName)) {
				isRagSearching = true;
				activeRagToolName = toolName;
				if (toolArgs && typeof toolArgs === "object") {
					activeRagQuery =
						toolArgs.query ||
						toolArgs.target ||
						toolArgs.symbol ||
						toolArgs.target_path ||
						toolArgs.pattern;
				}
			}
		}

		const isBash =
			activeToolName?.toLowerCase().includes("bash") ||
			activeToolName?.toLowerCase().includes("shell");
		if (isBash) {
			activity = "bash_exec";
		}

		return {
			activity,
			intensity,
			tokenStreamingSpeed: isRagSearching
				? 60
				: activity === "tool_exec" || activity === "bash_exec"
					? 40
					: 0,
			activeToolName,
			activeRagQuery,
			activeRagToolName,
			isRagSearching,
			activeChatTool,
			activeChatFilePath,
			activeChatPivotClass,
			shockwavePulse: 0,
			electricArcsCount: isRagSearching ? 24 : activity === "tool_exec" ? 16 : 0,
		};
	}, [mcpMetrics, activeCalls]);

	// Shockwave imediato ao registrar nova chamada MCP ou evento
	useEffect(() => {
		if (mcpMetrics.length > lastMetricCountRef.current) {
			lastMetricCountRef.current = mcpMetrics.length;
			setPulseKey((k) => k + 1);
		}
	}, [mcpMetrics.length]);

	return {
		state,
		pulseKey,
		connectionStatus,
		workspaceName: activeWorkspace?.name || "Default Workspace",
	};
}
