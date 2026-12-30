---
id: submodule-server-acp
type: submodule-design
status: active
title: acp — Code OSS Agent Client Protocol adapter
parent: module-server
depends-on: [module-server]
tags: [acp, server]
---

## Responsibility

The Code OSS-facing Agent Client Protocol v2 adapter. It translates ACP stdio JSON-RPC into ThinkRail's
in-process pi sessions without involving the browser WebSocket contract or starting a second agent runtime.

## Boundary

- **Owns:** ACP version negotiation, stdio framing, the baseline session lifecycle, prompt/update/cancel
  translation, and ACP-safe structured errors.
- **Uses:** the server's pi runtime and session primitives, plus the selected cwd supplied by the ACP client.
- **Public surface:** a launcher entry invoked by `thinkrail acp`; no browser client imports this module.
- **Forbidden:** writing non-protocol data to stdout, spawning pi or another agent runtime, importing web
  code/contracts for ACP shapes, and silently widening a cwd beyond the ACP session roots.

## Contract

The first implementation supports ACP v2 baseline text prompts and session state/message updates. It uses
`session/new`, `session/prompt`, `session/cancel`, and `session/close`; it negotiates ACP v2 by accepting
clients that request version 2 or newer and rejecting older versions. ThinkRail-only interactive UI tools
are not advertised as ACP capabilities until an explicit mapping exists.

The adapter emits `user_message` and `agent_message_chunk` updates with stable per-session message IDs;
Pi's `text_delta` events are forwarded as ACP text chunks, while other Pi events remain internal until
an explicit ACP mapping exists.

The adapter uses a headless `createAgentSession` path for cwd-direct sessions. This is intentionally
separate from the browser `AgentSessionManager`, whose domain lifecycle requires a ThinkRail workspace.
The headless path still uses the same configured pi runtime, provider catalog, skills, extensions, and
resource policy; it does not create a synthetic worktree or a second runtime.

ACP stdout is machine-readable JSON-RPC only. Diagnostics use stderr through the existing logger boundary.
