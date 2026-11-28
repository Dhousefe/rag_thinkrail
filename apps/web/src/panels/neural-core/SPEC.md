---
id: submodule-web-neural-core
type: submodule-design
status: active
title: Neural Core — grafo vetorial e ações RAG atômicas
parent: module-web
depends-on: [module-contracts]
tags: [web, panels, neural-core, rag, graph, atomic]
---

## Responsibility

Renderização do grafo vetorial Hermes e orquestração das ações RAG disparadas pelos botões do painel. O submódulo é props-driven: recebe amostras, nós e chunks já resolvidos pelo host e não acessa `server`/`shared`.

## Public surface

`index.ts` é o único barrel. `NeuralCorePanel` compõe os componentes de `components/` e o hook `useHermesAtomicActions`. Nenhum outro arquivo do painel chama `getTransport()` diretamente.

## Allowed dependencies

`@thinkrail/contracts`, `@thinkrail/ui/*`, `@remixicon/react`, `@/transport`, `@/store`, React e utilitários locais do submódulo.

## Forbidden reaches

`packages/server`, `packages/shared`, SQLite, `bun:sqlite`, acesso direto a `~/.hermes`, e qualquer RPC fora do barrel de transporte.

## Atomic RAG invariants

- Cada ação de botão produz **uma** chamada `hermes.atomicQuery` com `queryId` estável; retry vive no transporte, nunca no componente.
- O estado da ação é transacional: `idle → running → success | error`. `running` nunca sobrevive a um `error`.
- Paginação usa o `cursor` opaco devolvido pelo host; nenhum `offset` numérico é calculado na UI.
- `source: "lexical"` e `warnings` são sempre exibidos quando presentes — fallback silencioso é proibido.
- A telemetria usa o campo `tool` normalizado do contrato de telemetria MCP, não correspondência por substring no nome cru da ferramenta.

## Verification

- Testes unitários: `resolvePivotNode`, `geometry`, `cameraController`, `searchBox`, `semanticFingerprint`.
- E2E Firefox cobre os botões de grafo; smoke desktop cobre o bundle do host.
- Nenhum `LIKE` no caminho padrão de busca do grafo (o host usa FTS5 + cosine + RRF; `LIKE` só no fallback explícito).
