# bb-plugin-fish-voice

Full-duplex `<500ms` real-time voice plugin for [BB](https://getbb.app) threads, powered by Fish Audio `realtime-1-mini` via OpenRouter or Fish Audio Direct.

## Features

- **Composer toggle + floating voice bar:** Waveform button right beside the native dictation mic (plus `+ → Live Voice` on compact viewports) and a persistent floating pill with a 5-bar live waveform, Interrupt/Mute/Resume controls, and a live `MM:SS · $0.0x` meter.
- **Two-speed agent bridge:** Unified first-person voice front-end with `get_live_context` for instant `<500ms` status answers, async `run_coding_task` / `abort_coding_task` delegation into the live BB thread, and `WHEN_IDLE` completion/approval delivery.
- **Automatic thread navigation:** Live 15-thread workspace map, `list_threads` and `switch_thread` voice tools, and automatic bidirectional `useBbContext` following when you click threads in BB.
- **9 studio presets + Fish Audio catalog:** Playable MP3 previews, Fish Audio search, My Voices filter, custom 32-char hex IDs, and per-project voice overrides in Settings → Fish Voice.
- **Anti-burn guardrails:** 90s idle auto-pause, 20s mute auto-pause, 15s hidden-tab auto-pause, 30-minute session cap, and configurable soft daily budget cap.

## Install

```sh
bb plugin install github:spanishflu-est1918/bb-plugin-fish-voice
```

## Configure

Set your OpenRouter API key (default provider, `fish-audio/realtime-1-mini`) in **Settings → Fish Voice** or via CLI:

```sh
bb plugin config fish-voice set openrouterApiKey <your-openrouter-key>
```

Optionally add a Fish Audio API key (`fishApiKey`) to search the full Fish Audio voice catalog or switch `provider` to `fish-audio`.

## CLI

```sh
bb fish-voice status [--json]
```

## Development

```sh
npm run typecheck
npm test
bb plugin build
```

## License

MIT
