# Jarvis Codex Project Instructions

## macOS Local Signing
- For local builds of `com.bigguan.jarvis-codex` on this Mac, always use the login-keychain identity `Jarvis Codex Local Development` (SHA-1 `B4035AE98DA51B2F173CF52BAACC758E5B35DF63`).
- Build with `APPLE_SIGNING_IDENTITY=B4035AE98DA51B2F173CF52BAACC758E5B35DF63 npm run build`.
- Run build-related checks with `APPLE_SIGNING_IDENTITY=B4035AE98DA51B2F173CF52BAACC758E5B35DF63 npm run check` so `wake:build` uses the same identity.
- Before signing, verify the identity with `security find-identity -v -p codesigning`. If it is unavailable, stop and report the missing identity; do not silently fall back to ad-hoc signing (`-`).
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
- Treat full/compact switching as a renderer/native surface transaction, not as a CSS-only animation. WindowServer can reuse an old WKWebView IOSurface after CSS has finished, so `transitionend`, DOM opacity, and synchronous layout are not proof that the visible native surface is current.
- Keep the accepted handoff sequence intact: wait for the source layout to settle; take a current `WKWebView` snapshot; show it in an independent borderless `NSWindow`; make only the original WebView transparent while keeping its containing window visible; resize and reposition atomically with `setFrame:display:`; flush the target layout; then request a second `WKWebView` snapshot at the target viewport as the render barrier. Prime the WebView behind the still-visible overlay at `0.01` alpha for the 50 ms live-surface handoff, then restore full alpha before removing the overlay on the main thread.
- Preserve both invariants: an old IOSurface must never be visibly exposed inside the new native frame, and the independent snapshot must preserve the visible scene while the WebView is transparent or its live surface is being primed. Snapshot transparency cannot occlude the underlying WebView, so never restore full WebView alpha until the non-zero-alpha prime has committed the replacement IOSurface.
- Fail closed if snapshot creation or installation fails. Leave the original window visible and do not resize instead of falling back to a transition that can expose stale, black, duplicated, or missing content.
- Never wait on `requestAnimationFrame` while the WebView is transparent and fully covered by the native overlay. WebKit can suspend those callbacks after the native resize and leave the WebView permanently transparent; the explicit target snapshot callback is the required post-resize barrier, with a bounded recovery that restores the WebView if the callback is interrupted.
- Do not reintroduce the rejected approaches: CSS-only fades, a clone or cover inside the same WebView, native-window concealment without a snapshot, `setFrame:display:false`, or forced synchronous WebView layout/display. These previously produced stale-image flashes, black rectangles, or a desktop-colored pause.
- Keep moving controls, including the microphone, on interpolable `left`/`top` coordinates with `--scene-transition-duration` and `--scene-transition-easing`; switching between `auto` edges or adding/removing translate offsets makes controls enter differently from the character. In compact mode, keep the microphone hidden and non-interactive at rest, then reveal it only on shell hover, `controls-visible`, or keyboard focus; active voice does not bypass the idle hiding rule.
- Preserve the transition contract in `tests/app-contract.test.mjs`. Verify changes with repeated shrink and expand cycles in a screen-composited recording and inspect every captured frame in both directions; window-only recording can bypass native composition and is not sufficient.
- See `docs/decisions/001-macos-webview-resize-surface-swap.md` for the complete rationale, rejected alternatives, implementation protocol, and accepted recording evidence.
