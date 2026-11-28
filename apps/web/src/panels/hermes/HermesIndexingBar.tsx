import {
	RiCheckLine,
	RiCloseLine,
	RiErrorWarningLine,
	RiFileCodeLine,
	RiLoader4Line,
	RiSpeedUpLine,
	RiTimeLine,
} from "@remixicon/react";
import { Button } from "@thinkrail/ui/button";
import { cn } from "@thinkrail/ui/utils";
import { getTransport } from "@/transport";
import type { HermesIndexingProgress } from "@/store";

export function HermesIndexingBar({ progress }: { progress: HermesIndexingProgress }) {
	const isVisible =
		progress.isIndexing ||
		progress.status === "scanning" ||
		progress.status === "indexing" ||
		progress.status === "completed" ||
		progress.status === "error";
	if (!isVisible) return null;

	const formatMs = (ms: number) => {
		if (ms < 1000) return `${ms}ms`;
		const seconds = (ms / 1000).toFixed(1);
		return `${seconds}s`;
	};

	const isCompleted = progress.status === "completed";
	const isError = progress.status === "error";
	const isScanning = progress.status === "scanning" || progress.totalFiles === 0;

	const filesPerSec =
		progress.elapsedMs > 0 && progress.processedFiles > 0
			? Math.round((progress.processedFiles / (progress.elapsedMs / 1000)) * 10) / 10
			: null;

	return (
		<div className="flex flex-col gap-12 rounded-lg border border-border-default bg-container-workspace-bg p-12 sm:p-16 shadow-xs transition-all min-w-0 max-w-full overflow-hidden">
			<div className="flex flex-wrap items-center justify-between gap-8 sm:gap-12 min-w-0">
				<div className="flex items-center gap-8 sm:gap-12 min-w-0 flex-1">
					{isCompleted ? (
						<div className="flex size-24 items-center justify-center rounded-full bg-feedback-success text-text-on-primary shrink-0">
							<RiCheckLine className="size-16" />
						</div>
					) : isError ? (
						<div className="flex size-24 items-center justify-center rounded-full bg-feedback-error text-text-on-primary shrink-0">
							<RiErrorWarningLine className="size-16" />
						</div>
					) : (
						<RiLoader4Line className="size-20 animate-spin text-primary shrink-0" />
					)}
					<div className="flex flex-col min-w-0 flex-1">
						<span className="tr-text-emphasis text-text-default truncate">
							{isCompleted
								? `Reindexação Concluída: ${progress.projectSlug}`
								: isError
									? `Falha na reindexação: ${progress.projectSlug || "..."}`
									: `Indexando Projeto Hermes: ${progress.projectSlug || "..."}`}
						</span>
						{progress.currentFile ? (
							<span className="flex items-center gap-4 tr-text-metadata text-text-muted truncate min-w-0">
								<RiFileCodeLine className="size-14 shrink-0" />
								<span className="truncate tr-code-text">{progress.currentFile}</span>
							</span>
						) : null}
					</div>
				</div>

				{progress.status === "stopped" ? (
					<span className="tr-text-metadata text-text-muted">Parado pelo usuário</span>
				) : null}
				{progress.isIndexing && !isError ? (
					<Button
						size="s"
						variant="ghost"
						onClick={() => void getTransport().request("hermes.stopIndexing", {})}
					>
						<RiCloseLine className="size-12" />
						Parar indexação
					</Button>
				) : null}

				<div className="flex flex-wrap items-center gap-8 sm:gap-12 text-text-muted tr-text-metadata shrink-0">
					{filesPerSec !== null ? (
						<div className="flex items-center gap-4">
							<RiSpeedUpLine className="size-16 text-primary shrink-0" />
							<span className="whitespace-nowrap">{filesPerSec} arq/s</span>
						</div>
					) : null}

					<div className="flex items-center gap-4">
						<RiTimeLine className="size-16 text-text-muted shrink-0" />
						<span className="whitespace-nowrap">Decorridos: {formatMs(progress.elapsedMs)}</span>
					</div>

					<div
						className={cn(
							"rounded-sm px-6 py-2 tr-text-emphasis shrink-0",
							isCompleted
								? "bg-feedback-success text-text-on-primary"
								: isError
									? "bg-feedback-error-subtle text-feedback-error"
									: "bg-primary-subtle text-primary",
						)}
					>
						{progress.percentage}%
					</div>
				</div>
			</div>

			{/* Barra de Progresso */}
			<div className="relative h-8 w-full overflow-hidden rounded-full bg-border-default">
				<div
					className={cn(
						"h-full transition-all duration-200 ease-out",
						isCompleted ? "bg-feedback-success" : "bg-primary",
					)}
					style={{ width: `${Math.max(2, Math.min(100, progress.percentage))}%` }}
				/>
			</div>

			{/* Predição de tempo restante e contadores com quebra fluida */}
			<div className="flex flex-wrap items-center justify-between gap-4 tr-text-metadata text-text-muted min-w-0">
				<span className="truncate min-w-0 flex-1">
					{isScanning
						? "Varrendo diretórios do projeto..."
						: `${progress.processedFiles.toLocaleString()} de ${progress.totalFiles.toLocaleString()} arquivos processados (AST + FTS5 + Embeddings)`}
				</span>
				<span className="tr-text-emphasis text-text-default shrink-0">
					{isCompleted
						? "Concluído!"
						: isError
							? progress.error || "A indexação falhou."
							: isScanning
								? "Calculando total de arquivos..."
								: progress.estimatedRemainingMs !== null
									? progress.estimatedRemainingMs > 0
										? `~${formatMs(progress.estimatedRemainingMs)} restantes`
										: "Concluindo..."
									: "Calculando estimativa preditiva..."}
				</span>
			</div>
		</div>
	);
}
