# AI Gateway

OpenAI-compatible gateway (zero-dependency Node) + own machine relay (A-Link).

- `/v1/chat/completions`, `/v1/models`, `/healthz`
- `/relay` WebSocket: sandbox agent <-> viewer (control JSON + VNC binary)
- `/desktop?machine=<id>`: embedded desktop page (noVNC)
- `/relay/status?machine=<id>`: relay online status
