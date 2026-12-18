---
name: fish-voice
description: "Configure and inspect the Fish Voice real-time full-duplex voice plugin for BB threads."
---

# Fish Voice

Talk live to any BB thread with `<500ms` full-duplex voice, instant barge-in, and async reply narration powered by Fish Audio `realtime-1-mini`.

## Configuration

Store your Fish Audio API key as a server-only secret setting:

```sh
bb plugin config fish-voice set fishApiKey <key>
```

Optional settings:
- `defaultVoiceId` — 32-character hex Fish Audio voice reference ID (blank uses Fish's default voice).
- `idleTimeoutSec` — auto-disconnect idle WebSocket after N seconds (default `90`, prevents unintended billing).
- `maxSessionSec` — hard per-session duration cap in seconds (default `1800` = 30 min).
- `mutePauseSec` — auto-pause WebSocket when muted for longer than N seconds (default `20`).
- `dailyBudgetUsd` — soft daily budget cap in USD (default `2.00`).

## CLI

```sh
bb fish-voice status [--json]
```

## Operating notes

- Browser microphone + `AudioWorklet` require HTTPS (works over BB Connect `https://<handle>.getbb.app`, Tailscale HTTPS, and `localhost`).
- Fish Audio Realtime1-Mini bills `$0.02/min` per open WebSocket minute; idle auto-pause and mute/background-tab guards close the socket automatically when not in use.
