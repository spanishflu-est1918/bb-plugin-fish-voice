## What you get

Fish Voice adds a live full-duplex voice toggle to every BB thread composer (and the `+` menu on compact viewports) plus a floating voice bar that stays connected as you move across threads.

- **Two-speed voice + coding loop:** Fish Audio `realtime-1-mini` handles sub-500ms turn-taking, interruption, and quick status answers directly, while dispatching code edits, commands, and workspace lookups asynchronously to your active BB agent thread (`run_coding_task`, `abort_coding_task`, `get_live_context`).
- **Bidirectional thread navigation:** Ask out loud to list active threads or switch to another thread (`list_threads`, `switch_thread`), or click any thread in the BB sidebar — the live voice session follows automatically without dropping the call.
- **Voice presets & per-project overrides:** Choose from 9 curated studio voices with instant MP3 previews in Settings, search the Fish Audio catalog or your cloned voices, and assign distinct voices per BB project.
- **Anti-burn billing guardrails:** Auto-pauses the WebSocket at `$0/min` after 90 seconds of idle silence, 20 seconds muted, or 15 seconds in a hidden tab, with a live session timer, cost meter, and configurable daily budget cap.

## How it works

1. Open Settings -> Fish Voice and add an OpenRouter API key (default, `fish-audio/realtime-1-mini`) or a Fish Audio API key (`realtime-1-mini`).
2. Click the waveform icon beside the microphone in any thread composer to start talking.
3. Speak naturally, interrupt mid-sentence to steer running turns, and hear concise spoken summaries when background work completes or needs approval.

## Requirements & costs

- Requires an [OpenRouter](https://openrouter.ai) account or a [Fish Audio](https://fish.audio) account with credits (`realtime-1-mini` is billed by the provider at `$0.02/min` / `$1.20/hr` while a WebSocket session is open).
- Browser microphone capture and `AudioWorklet` require HTTPS (works on localhost, BB Connect, and Tailscale HTTPS).
