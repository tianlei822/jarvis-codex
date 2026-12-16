# Jarvis Codex Project Instructions

## macOS Local Signing
- For local builds of `com.bigguan.jarvis-codex` on this Mac, always use the login-keychain identity `Jarvis Codex Local Development` (SHA-1 `B4035AE98DA51B2F173CF52BAACC758E5B35DF63`).
- Build with `APPLE_SIGNING_IDENTITY=B4035AE98DA51B2F173CF52BAACC758E5B35DF63 npm run build`.
- Run build-related checks with `APPLE_SIGNING_IDENTITY=B4035AE98DA51B2F173CF52BAACC758E5B35DF63 npm run check` so `wake:build` uses the same identity.
- Before signing, verify the identity with `security find-identity -v -p codesigning`. A sandboxed Codex command can falsely report `0 valid identities found` because it cannot access the login keychain; rerun the same command outside the sandbox and treat that result as authoritative. If the outside-sandbox check is missing the identity, stop and report it; do not silently fall back to ad-hoc signing (`-`).
- Stable certificate-based signing preserves the designated requirement across rebuilds and avoids invalidating macOS TCC access used by Codex child processes. Ad-hoc signing changes the code identity after rebuilds.
- This self-signed identity is for local development only. Do not export or commit its private key, and do not use it for public distribution or Apple notarization.

## Cleanup Safety
- The local Jarvis launcher is `~/.local/bin/jarvis`. It opens `src-tauri/target/release/bundle/macos/Jarvis Codex.app` from this checkout.
- Do not delete either launcher dependency during cleanup: preserve both `~/.local/bin/jarvis` and `src-tauri/target/release/bundle/macos/Jarvis Codex.app`.
- Do not run `cargo clean`, remove all of `src-tauri/target`, or otherwise delete the release app bundle unless the same task immediately rebuilds it with the required `APPLE_SIGNING_IDENTITY` and verifies `~/.local/bin/jarvis` afterward.
- Preserve `scripts/build-wake-helper.sh` and `src-tauri/wake-helper/{JarvisWakeListener.swift,Info.plist,Entitlements.plist}`. The release app embeds the generated `JarvisWakeListener.app`; deleting the tracked sources breaks future launcher rebuilds.

## macOS Wake Listener Experience
- `JarvisWakeListener` and Pauli's listener intentionally have different bundle identifiers, executable names, event-file prefixes, and exact-name `pkill -x` targets. Keep those identities app-specific; never use a broad listener/process match or terminate the other app's helper.
- Multiple CoreAudio clients may coexist, but another listener or WebRTC session can rebuild the input pipeline after Jarvis has emitted `ready`. A live helper process and a stale `ready` flag do not prove that audio buffers or the recognition task are still healthy.
- Keep the wake task self-healing: bias recognition with `contextualStrings`; serialize callbacks on the main queue; invalidate stale callbacks with a recognition generation; restart on final/error states, unhealthy task states, and `AVAudioEngineConfigurationChange`; emit `restarting` so the Rust supervisor clears `wake_ready`; then emit `ready` only after the replacement task is installed.
- During Codex Voice, disarm and await only Jarvis's own helper before WebRTC acquires the microphone, then rearm it after Voice stops or fails. Do not solve cross-app contention with a shared lock that leaves one character permanently unable to wake.
- Preserve the wake recovery contract in `tests/app-contract.test.mjs`. For runtime diagnosis, compare the app-specific `*-wake-<pid>.jsonl` event files, exact helper processes, and CoreAudio errors in unified logs; repeated `ready`/`restarting` events are more meaningful than process existence alone.

## macOS Scene Transition Experience
- Before changing full/compact switching, read [ADR-001](docs/decisions/001-macos-webview-resize-surface-swap.md). Preserve the visible scene throughout handoff and never expose an old IOSurface in the new frame.
- After source layout settles, install a current WKWebView snapshot in an independent borderless NSWindow. On failure leave the original visible and skip resize. Keep its window visible, make only the WebView transparent, resize atomically with `setFrame:display:`, then flush the target layout.
- Use the target-viewport snapshot callback as the render barrier with bounded recovery to restore the WebView. Never wait for `requestAnimationFrame` under the overlay. Prime the live surface behind it at `0.01` alpha for 50 ms, restore full alpha, then remove the overlay on the main thread.
- Avoid all rejected shortcuts in ADR-001, including CSS-only fades, DOM clones or covers, window concealment, `setFrame:display:false` and forced synchronous WebView layout/display.
- Animate moving controls including the microphone with interpolable `left`/`top`, `--scene-transition-duration` and `--scene-transition-easing`. Avoid `auto` edges and changing translate offsets. In compact mode hide and disable the idle microphone even during voice, revealing it only on shell hover, `controls-visible` or keyboard focus.
- Preserve `tests/app-contract.test.mjs`. For transition changes record repeated shrink and expand cycles with screen composition and inspect every frame in both directions. Window-only recordings are insufficient.
