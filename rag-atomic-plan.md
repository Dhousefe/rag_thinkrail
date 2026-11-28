---
id: plan-rag-atomic
type: implementation-plan
status: draft
title: RAG atômico — unificar grafos, botões e retrieval sem regressão
parent: architecture
tags: [rag, hermes, neural-core, contracts, web-ui, server-engine, non-regression]
---

# Plano: RAG atômico no ThinkRail

## Objetivo

Garantir que **toda ação de botão que manipula o grafo** (painel Neural Core, gestão de projetos, barra de indexação) passe por **uma única operação RAG atômica**, tipada, observável e verificável — reaproveitando o índice vetorial Jina já existente — sem regredir precisão, latência, token economy ou empacotamento desktop.

## Definição de "atômico"

Uma ação é atômica quando satisfaz todos os invariantes:

- **A1 — Um alvo:** o `projectSlug` canônico é resolvido uma vez por ação, nunca re-resolvido por RPC filha.
- **A2 — Uma intenção, uma chamada:** nós + arestas + chunks + estatísticas de uma intenção vêm em **uma** RPC; retry é do transporte, não da UI.
- **A3 — Um motor:** `code_search` (MCP) e `searchGraphNodes` (UI) compartilham a mesma implementação de retrieval. Hoje não compartilham.
- **A4 — Cursor estável:** paginação por cursor opaco (`slug:lastRowid:indexedAt`), não por `OFFSET`, para sobreviver a reindex concorrente sem duplicar/perder nós.
- **A5 — Estado transacional:** a UI só publica estado final (sucesso ou erro); nenhum estado intermediário órfão (ex.: `isLoading` preso após falha).
- **A6 — Observável:** latência, tokens e provedor por chamada, correlacionados por `queryId`.
- **A7 — Verificável:** cada mudança passa pelo benchmark RAG + gates de fronteira + smoke desktop.

## Diagnóstico (evidências no código atual)

| # | Gap | Onde | Impacto |
|---|---|---|---|
| G1 | `searchGraphNodes` usa apenas `LIKE` em 5 colunas; **ignora os 7.934 embeddings** | `packages/server/src/host/hermes.ts:2348-2387` | Precisão 62% (alvo 65%); vetores Jina ociosos no caminho do grafo |
| G2 | Uma intenção dispara RPCs soltas: `searchGraphNodes` + `getNodeChunks` em `Promise.all`, depois `getNodeChunks` de novo ao selecionar | `apps/web/src/panels/NeuralCorePanel.tsx:924-933`, `:1213` | 2–3 round trips por interação; sem coalescência |
| G3 | Retry de 3 tentativas implementado dentro do componente | `NeuralCorePanel.tsx:313-330` | Duplicação de lógica, sem `queryId`, sem idempotência |
| G4 | Paginação por `OFFSET` com `ORDER BY CASE...token_estimate DESC` | `hermes.ts:1688-1703` | Lotes instáveis se reindex rodar entre requisições |
| G5 | `neural-core/` tem 14 arquivos e **nenhum `SPEC.md`**; painel tem 2.060 linhas | `apps/web/src/panels/neural-core/`, `NeuralCorePanel.tsx` | Viola a regra de fronteira fractal do repo; lógica de RAG acoplada à renderização |
| G6 | Atividade RAG inferida por `string.includes("code_search")` | `neural-core/useNeuralCoreState.ts:62-115` | Telemetria quebra ao renomear ferramenta |
| G7 | `checkProjectFreshness` existe no contrato mas nenhum botão do grafo o consulta | `wsProtocol.ts:462`, `HermesProjectsView.tsx` | Reindex dispara mesmo sem arquivos alterados |
| G8 | Benchmark cobre só `code_search`, nunca os métodos de grafo | `scripts/rag-benchmark-suite.ts` | Mudanças no grafo não têm gate de não-regressão |

## Fases

### F0 — Fundação contratual

1. Criar `apps/web/src/panels/neural-core/SPEC.md` (`status: active`): responsabilidade, superfície pública (`index.ts` já existe), dependências permitidas (`contracts`, `transport`, `@thinkrail/ui`), proibição de importar `server`/`shared` e de conter RPC direto fora do barrel.
2. Em `packages/contracts/src/hermes.ts`, adicionar:
   - `HermesAtomicQueryInput { intent: "graph"|"search"|"node"|"stats"; query?: string; projectSlug?: string; cursor?: string; limit?: number }`
   - `HermesAtomicQueryResult { queryId: string; cursor?: string; nodes; edges; chunks; stats; warnings: string[]; source: "vector"|"lexical-fallback" }`
   - `queryId` é gerado no cliente e devolvido em todos os eventos de telemetria (A6).
3. Registrar a decisão A1–A7 em `packages/server/src/host/SPEC.md` e `apps/web/src/panels/SPEC.md`.

**Gate:** `check:spec-surface`, `check:boundaries`, `typecheck`.

### F1 — Um motor de retrieval (ataca G1 e G3)

1. Extrair o cálculo de `searchHermesGraphNodes` para `packages/server/src/host/hermesSearch.ts` (mesmo submódulo host; barrel já é `handlers.ts`, manter export interno via `hermes.ts`).
2. O motor executa, **nesta ordem**:
   - `l2j_chunk_fts` (BM25) com o mesmo normalizador de query de `code_search` do MCP;
   - cosine sobre `l2j_embeddings_cache` (vetor da query gerado uma vez e cacheado por hash de query+modelo);
   - **RRF** (`1/(60+rank_fts) + 1/(60+rank_cosine)`) para produzir o ranking final;
   - `LIKE` apenas quando `mode: "lexical"` for explicitamente pedido ou o cache vetorial estiver vazio (`warnings: ["lexical-fallback"]`).
3. `code_search` do MCP passa a chamar o mesmo motor — um contrato, dois consumidores (A3).
4. Feature flag `HERMES_VECTOR_FUSION=0` mantém o ranking antigo para comparação A/B no benchmark.

**Gate:** benchmark com precisão **>= 65%** e Hit Rate **>= 82%**, token economy **>= 70%**. Se a fusão derrubar a precisão, desligar a flag e ajustar pesos antes de seguir.

### F2 — RPC atômica no host (ataca G2 e G4)

1. Novo handler `hermes.atomicQuery` em `handlers.ts`, delegando a `getHermesAtomicQuery()` em `hermes.ts`.
2. Cursor opaco codificado como `base64url(slug|lastRowid|indexedAt)`. O `indexedAt` permite detectar reindex entre lotes e reancorar sem duplicatas.
3. `requestWithRetry` no transport (`apps/web/src/transport`): retry com backoff e **mesmo `queryId`**; idempotência garantida porque a operação é somente leitura.
4. Manter `getVectorGraph`, `searchGraphNodes` e `getNodeChunks` **deprecados mas funcionais** até o fim da F3 — nenhuma remoção abrupta de contrato.

**Gate:** teste de cursor com reindex concorrente (2 lotes, 0 duplicatas, 0 perdas); teste de idempotência por `queryId`.

### F3 — Migração dos botões (ataca G2, G3, G5, G6, G7)

1. `NeuralCorePanel.tsx`: substituir os três pontos de chamada (`:315`, `:686`, `:924`, `:1213`) por `hermes.atomicQuery` com a intenção correta. Remover o loop de retry manual.
2. Extrair as ações para `useHermesAtomicActions()` em `neural-core/` (um único dono de estado, A5). Cada ação expõe `{ run, status, error, result }` e faz rollback atômico em caso de falha.
3. `HermesProjectsView.tsx`: botão de reindex passa a chamar `hermes.checkProjectFreshness` primeiro; se `anyStale === false`, não reindexa (A7 e economia de GPU).
4. `useNeuralCoreState.ts`: trocar `string.includes(...)` pelo campo `method` do contrato de telemetria MCP.
5. `NeuralCorePanel.tsx` reduz ao mínimo: composição dos componentes de `neural-core/components/` + chamada ao hook. Nenhum `getTransport()` direto no painel.

**Gate:** lint focal, `typecheck`, teste unitário do hook, E2E Firefox (14 testes focais já validados).

### F4 — Não-regressão

1. Estender `scripts/rag-benchmark-suite.ts` com casos para `hermes.atomicQuery` (intenções `graph`, `search`, `node`), reusando o Golden Dataset (39 casos).
2. Adicionar ao dataset: `tc_40_atomic_query_cursor`, `tc_41_rrf_vs_lexical`, `tc_42_button_freshness`.
3. Rodar, nesta ordem, ao final da mudança consolidada:
   - `bun run test`, `bun run typecheck`, `bun run lint`;
   - `bun run check:deps`, `check:boundaries`, `check:seams`, `check:spec-surface`;
   - `bun run e2e` (suíte completa sem agente);
   - `bun run smoke:desktop` + `installerSmoke.ts` no artefato stable;
   - `bun run rag:reindex` (incremental) e benchmark final.

**Critérios de aceite:**

| Métrica | Baseline atual | Alvo |
|---|---|---|
| Hit Rate | 82% | >= 82% |
| Precision | 62% | >= 65% |
| MRR | 0,78 | >= 0,78 |
| Economia de tokens | 71% | >= 70% |
| RPCs por intenção de botão | 2–3 | **1** |
| Chamadas `LIKE` no caminho default do grafo | 100% | **0** |
| Lotes com duplicata sob reindex | não medido | **0** |

### F5 — Curadoria e índice

1. `bun run rag:reindex` (já incremental: compara `sha256` + `mtime_ms`).
2. Registrar cada descoberta com `scripts/record-rag-discovery.ts`.
3. `bun run rag-benchmark-suite.ts` final; se Hit Rate < 80% ou Precision < 65%, bloquear handoff.

## Riscos e mitigação

| Risco | Mitigação |
|---|---|
| RRF muda ranking e derruba precisão | Flag `HERMES_VECTOR_FUSION`, comparação A/B no benchmark antes de migrar a UI |
| Query embedding incrementa latência por clique | Cache por hash(query+modelo) obrigatório desde F1 |
| Cursor opaco é quebra de contrato | Handlers antigos permanecem; UI migra primeiro; contrato novo é aditivo |
| Reindex concorrente ao paginar | `indexedAt` no cursor + reancoragem; teste dedicado em F2 |
| Painel de 2.060 linhas dificulta extração | F3 move ações para `neural-core/`, sem mudar aparência (GIF de validação visual) |
| Jina em CPU por fallback silencioso | `/health` com `gpu: true` é gate pré-benchmark |

## Fora de escopo

- Reescrever o motor de grafos WebGL (`neural-engine`) — a mudança é só na origem dos dados.
- Trocar o modelo Jina ou o contrato de 768 dimensões.
- Alterar o fluxo de empacotamento desktop já validado (o script de reindex já está embutido em `runtime/scripts/`).
- Quantização INT8 e IO binding — seguem como melhorias de performance independentes, registradas em `packages/server/src/embeddings/SPEC.md`.

## Verificação final (2026-11-28)

| Gate | Resultado |
|---|---|
| `bun run typecheck:root` | OK |
| `bun run build:binary` | OK — `apps/cli/dist/thinkrail-v18.0.0` contém `hermes.atomicQuery` |
| `bun run check:deps` / `check:boundaries` / `check:seams` / `check:spec-surface` | OK |
| `bun run check:compiler` | OK após regenerar o censo do React Compiler |
| `bun run rag:reindex` | Incremental: 4 arquivos alterados, 1847 inalterados pulados |
| Benchmark (43 casos) | Hit 84%, Precision 68%, MRR 0,81, economia 77% (ciclo 73%) |
| Golden Dataset | 44 casos; descoberta `tc_44_shared-utils_searchunified` registrada |
| Jina/Vulkan (RX 580) | `WebGpuExecutionProvider`, `gpu: true`, embed 768 dims |
| GIF de inspeção visual | `.thinkrail/context/visual-reviews/rag-atomic-actions.gif` gerado (38 quadros, 2,13 KB) |

O motor único passou a residir em `@thinkrail/shared/hermesSearch`: FTS5 (OR seguro) + cosine Jina
com RRF (K=60) e `pathContains` aplicado **antes** do corte, o que eliminou a perda de candidatos do
cluster por truncamento global. O cursor opaco `slug|lastRowid|indexedAt` substitui `OFFSET` e a UI
dedupe por `id` ao mesclar lotes. O hook `useHermesAtomicActions` usa retry, chave estável de
in-flight e `queryId` apenas para correlação/telemetria.

Nota de ambiente: os testes `gitExec` e `shellEnv` falham com `LC_ALL` pt_BR por mensagens do git
traduzidas; com `LC_ALL=C` passam. `bun run lint` ainda reporta erros preexistentes no repositório
(1645), nenhum introduzido nos arquivos atômicos; `handlers.ts` já tinha imports desorganizados no HEAD.

### Certificação do desktop (2026-11-28)

`bun run desktop:package:stable` gerou `stable-linux-x64-ThinkRail.tar.zst`,
`linux-x64-ThinkRail-Setup.tar.gz` e `stable-linux-x64-update.json` em `apps/desktop/artifacts/`.
O bundle interno foi extraído e inspecionado:

- `runtime/server-runtime.ts` contém `hermes.atomicQuery`;
- `views/web/assets/index-C93vpvaE.js` contém `hermes.atomicQuery` (call site da UI);
- `runtime/scripts/rag-reindex.js` está presente (8,5 MB) e contém a lógica incremental `mtime_ms`;
- `smoke:desktop` e `installerSmoke.ts <setup.tar.gz> stable` passaram, inclusive o reindex pelo runner.

Não-regressão: as falhas remanescentes de `bun run test` (UI `isImeComposing`, `buttonUsage`,
`settingsNavGroups`, catálogos de locale, `isDiffTooExpensive`, `gitExec`, `terminalManager`) foram
reproduzidas em worktree limpo em `HEAD`, logo são preexistentes ou ambientais. As falhas esparsas de
`bun run e2e` são timeouts de terminal/layout sob carga; uma segunda execução com
`THINKRAIL_E2E_SHARDS=2` reproduziu o mesmo padrão. `e2e/terminals.spec.ts` executado isoladamente
em worktree limpo (`HEAD`) falhou nos mesmos 12 testes (11 passaram), confirmando que o conjunto é
preexistente neste ambiente e não decorre das mudanças atômicas. Os outros cinco testes que falharam
no E2E atual (`agent-harness`, `close-quit-shortcuts`, `layout`, `project-home-chrome`, `tool-rails`)
também falharam em `HEAD` limpo (76 passaram). `history-search`, que falhou apenas sob carga, passa
isoladamente tanto em `HEAD` (18/18) quanto na árvore alterada (18/18).
