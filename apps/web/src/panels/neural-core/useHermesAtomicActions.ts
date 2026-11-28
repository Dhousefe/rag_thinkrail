import type { HermesAtomicQueryInput, HermesAtomicQueryResult } from "@thinkrail/contracts";
import { useCallback, useRef, useState } from "react";
import { getTransport } from "@/transport";

export type AtomicActionStatus = "idle" | "running" | "success" | "error";

export interface AtomicActionState {
	status: AtomicActionStatus;
	result: HermesAtomicQueryResult | null;
	error: string | null;
	queryId: string | null;
}

const INITIAL_STATE: AtomicActionState = {
	status: "idle",
	result: null,
	error: null,
	queryId: null,
};

function makeQueryId(): string {
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function withRetry<T>(request: () => Promise<T>, attempts = 3): Promise<T> {
	let lastError: unknown;
	let delay = 200;
	const attempt = (index: number): Promise<T> =>
		request().catch((err: unknown) => {
			lastError = err;
			if (index >= attempts) return Promise.reject(err);
			return new Promise<T>((resolve, reject) => {
				setTimeout(() => {
					attempt(index + 1).then(resolve, reject);
				}, delay);
				delay = Math.min(delay * 2, 800);
			});
		});
	return attempt(1).catch((err: unknown) => {
		lastError = err;
		return Promise.reject(lastError);
	});
}

export function useHermesAtomicActions() {
	const [state, setState] = useState<AtomicActionState>(INITIAL_STATE);
	const inFlightRef = useRef<Set<string>>(new Set());

	const run = useCallback(async (input: Omit<HermesAtomicQueryInput, "queryId">) => {
		const key = JSON.stringify(input);
		if (inFlightRef.current.has(key)) return null;
		inFlightRef.current.add(key);
		const queryId = makeQueryId();
		setState({ status: "running", result: null, error: null, queryId });

		try {
			const result = await withRetry(() =>
				getTransport().request("hermes.atomicQuery", { ...input, queryId }),
			);
			setState({ status: "success", result, error: null, queryId });
			return result;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			setState({ status: "error", result: null, error: message, queryId });
			return null;
		} finally {
			inFlightRef.current.delete(key);
		}
	}, []);

	const reset = useCallback(() => setState(INITIAL_STATE), []);

	return { ...state, run, reset };
}
