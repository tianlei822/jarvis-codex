import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const frontend = await read("../src/main.ts");
const localization = await read("../src/i18n.ts");
const styles = await read("../src/style.css");
const backend = await read("../src-tauri/src/lib.rs");
const cargoManifest = await read("../src-tauri/Cargo.toml");
const tauriConfig = JSON.parse(await read("../src-tauri/tauri.conf.json"));
const wakeHelper = await read("../src-tauri/wake-helper/JarvisWakeListener.swift");
const wakeHelperInfo = await read("../src-tauri/wake-helper/Info.plist");
const wakeBuildScript = await read("../scripts/build-wake-helper.sh");
const entitlements = await read("../src-tauri/Entitlements.plist");
const helperEntitlements = await read("../src-tauri/wake-helper/Entitlements.plist");
const infoPlist = await read("../src-tauri/Info.plist");
const agentsInstructions = await read("../AGENTS.md");
const architecture = await read("../docs/ARCHITECTURE.md");
const resizeDecision = await read("../docs/decisions/001-macos-webview-resize-surface-swap.md");
const appIconSource = await read("../src-tauri/icons/jarvis-line.svg");
const appIcon = await readFile(new URL("../src-tauri/icons/icon.png", import.meta.url));
const trayIcon = await readFile(new URL("../src-tauri/icons/tray-template.png", import.meta.url));

function assertMatches(source, patterns) {
  for (const pattern of patterns) assert.match(source, pattern);
}

test("Voice uses the Codex app-server WebRTC lifecycle", () => {
  assertMatches(backend, [
    /"version":\s*"v3"/,
    /"transport":\s*\{"type":\s*"webrtc"/,
    /"app-server",\s*"--enable",\s*"realtime_conversation",\s*"--stdio"/,
    /"thread\/realtime\/appendText"/,
    /"turn\/interrupt"/,
    /"flushTranscriptTailOnSessionEnd":\s*false/,
  ]);
  assert.match(frontend, /append_codex_voice_text/);
  assert.doesNotMatch(frontend, /OPENAI_API_KEY|ChatGPT.*button|hotkey/i);
});

test("wake phrase startup keeps native permissions and manual autostart", () => {
  assertMatches(frontend, [
    /listen<WakeEvent>\("jarvis-wake"/,
    /void startDirectVoice\(\{ coldStart: payload\.cold === true \}\)/,
    /const attempts = coldStart \? 6 : 1/,
    /consume_cold_wake/,
    /request_microphone_permission/,
    /async function stopDirectVoiceAndRearm\(\)/,
    /if \(state\.directVoice\?\.voiceActive \|\| peer\) void stopDirectVoiceAndRearm\(\)/,
    /async function recoverFailedVoiceConnection\(connection: RTCPeerConnection\)/,
    /connection\.connectionState === "failed"[\s\S]*?void recoverFailedVoiceConnection\(connection\)/,
    /const AUTOSTART_POLICY_KEY = "jarvis\.autostartPolicy:v1"/,
    /localStorage\.setItem\(AUTOSTART_POLICY_KEY, "manual"\)/,
  ]);
  assertMatches(wakeHelper, [
    /NSWorkspace\.shared\.openApplication/,
    /configuration\.arguments\s*=\s*\["--jarvis-wake"\]/,
    /requiresOnDeviceRecognition = true/,
  ]);
  assert.match(entitlements, /com\.apple\.security\.device\.audio-input/);
  assert.match(helperEntitlements, /com\.apple\.security\.device\.audio-input/);
  assertMatches(backend, [
    /fn raise_jarvis_window_after_wake/,
    /sleep\(Duration::from_millis\(450\)\)\.await;\s*raise_jarvis_window\(&app\)/,
    /Some\("wake"\)[\s\S]*?raise_jarvis_window_after_wake\(&app\)/,
    /async fn consume_cold_wake[\s\S]*?raise_jarvis_window_after_wake\(&app\)/,
  ]);
  assert.doesNotMatch(frontend, /invoke\("set_autostart", \{ enabled: true \}\)/);
});

test("wake listener recovers when another audio client changes the input pipeline", () => {
  assertMatches(wakeHelper, [
    /private var audioEngine = AVAudioEngine\(\)/,
    /request\.contextualStrings = contextualPhrases/,
    /recognitionGeneration/,
    /replaceAudioEngine\(\)/,
    /audioEngine = AVAudioEngine\(\)/,
    /buffer\.frameLength > 0/,
    /markAudioReady\(for: generation\)/,
    /readyGeneration == generation/,
    /result\.isFinal/,
    /scheduleRecognitionRestart/,
    /recognitionHealthCheckInterval/,
    /scheduleRecognitionHealthCheck/,
    /AVAudioEngineConfigurationChange/,
    /"type": "restarting"/,
  ]);
  assert.match(
    backend,
    /Some\("restarting"\)\s*=>\s*\{\s*state\.wake_ready\.store\(false/,
  );
  assertMatches(agentsInstructions, [
    /## macOS Wake Listener Experience/,
    /different bundle identifiers, executable names, event-file prefixes, and exact-name `pkill -x` targets/,
    /AVAudioEngineConfigurationChange/,
    /Do not solve cross-app contention with a shared lock/,
  ]);
});

test("threads, workspaces, and permission profiles remain resumable", () => {
  assertMatches(frontend, [
    /jarvis\.workspace/,
    /jarvis\.threadId:/,
    /id="new-thread"/,
    /type PermissionMode = "safe" \| "auto" \| "full"/,
  ]);
  assertMatches(backend, [
    /"thread\/resume"/,
    /validated_workspace/,
    /enum PermissionMode/,
    /approval_policy: "on-request"/,
    /approval_policy: "never"/,
    /sandbox: "workspace-write"/,
    /sandbox: "danger-full-access"/,
  ]);
});

test("computer use and sub-agent work is approved and visible in Jarvis", () => {
  assertMatches(backend, [
    /fn server_request_response\(method: &str, params: &Value, approved: bool\)/,
    /"mcpServer\/elicitation\/request" =>/,
    /json!\(\{"action": "decline"\}\)/,
    /"execCommandApproval" \| "applyPatchApproval"/,
    /"item\/permissions\/requestApproval" =>/,
    /Jarvis cannot answer \{method\}/,
    /use Computer Use \(cua_repl\)/,
    /wait for the user's spoken confirmation/,
    /Delegate long or parallel work to sub-agents/,
  ]);
  assertMatches(frontend, [
    /function describeApproval\(/,
    /\$\("#approval-copy"\)\.textContent = describeApproval\(approvalQueue\[0\]\)/,
    /method === "item\/started"/,
    /item\.server === "cua_repl"/,
    /case "collabAgentToolCall":/,
  ]);
  assertMatches(localization, [/activityComputerUse: "操作电脑/, /activityComputerUse: "Using computer/]);
});

test("the glanceable transcript identifies speakers without truncating history", () => {
  assertMatches(frontend, [
    /id="history-trigger"[^>]*aria-controls="history-hud"[^>]*aria-expanded="false"/,
    /id="history-hud"[^>]*role="dialog"[^>]*aria-modal="true"/,
    /id="history-scroll"[^>]*role="log"/,
    /const LYRIC_MAX_LINES = 3/,
    /const HISTORY_MAX_ENTRIES = 160/,
    /function createLyricLine/,
    /className = "lyric-role"/,
    /className = "lyric-copy"/,
    /const transcriptDeduper = new TranscriptDeduper\(\)/,
    /let agentHistoryUsesRealtime = false/,
    /let liveLyrics: Partial<Record<LyricRole, HTMLElement>> = \{\}/,
    /let liveHistoryEntries: Partial<Record<LyricRole, HTMLElement>> = \{\}/,
    /function discardDuplicateLiveTranscript/,
    /findTranscriptEntryToDiscard/,
    /function mirrorAgentTranscriptToHistory/,
    /agentHistoryUsesRealtime = state\.directVoice\?\.voiceActive === true/,
    /updateLiveLyric\(\s*"jarvis",\s*agentMessageBuffer,\s*"agent",\s*mirrorAgentTranscriptToHistory\(\),?\s*\)/,
    /finalizeLiveLyric\("jarvis", text \|\| assistantTranscriptBuffer, "realtime"\)/,
    /event\.key === "Escape"/,
    /event\.key === "Tab"/,
  ]);
  assertMatches(styles, [
    /\.shell\{[^}]*--dock-bottom:max\(24px,calc\(50% - var\(--rig-half-height\) \+ 18px\)\)/,
    /\.history-trigger\{[^}]*bottom:calc\(var\(--dock-bottom\) \+ 72px\)/,
    /\.lyric-line\{[^}]*white-space:pre-wrap/,
    /\.lyric-role\{/,
    /\.history-hud\{[^}]*backdrop-filter:blur/,
    /\.history-backdrop\{[^}]*radial-gradient\([^;]*,transparent\)/,
  ]);
  assert.doesNotMatch(frontend, /let liveLyric: HTMLElement|let liveHistoryEntry: HTMLElement/);
  assert.doesNotMatch(styles, /-webkit-line-clamp|text-overflow:ellipsis[^}]*\.lyric|\.history-trigger\{bottom:118px/);
});

test("subtitle palettes, language, and voice selection stay configurable", () => {
  assertMatches(frontend, [
    /type SubtitlePalette = "dual" \| "ice" \| "amber" \| "mint"/,
    /const SUBTITLE_PALETTE_KEY = "jarvis\.subtitlePalette"/,
    /const VOICE_KEY = "jarvis\.voice"/,
    /invoke<VoiceCatalog>\("list_codex_voices"/,
    /localStorage\.setItem\(LANGUAGE_KEY, language\)/,
    /invoke\("set_app_language", \{ language \}\)/,
  ]);
  for (const palette of ["dual", "ice", "amber", "mint"]) {
    assert.match(frontend, new RegExp(`data-subtitle-palette="${palette}"`));
    assert.match(styles, new RegExp(`data-subtitle-palette="${palette}"`));
  }
  assertMatches(localization, [
    /subtitlePaletteTitle: "字幕配色"/,
    /subtitlePaletteTitle: "Subtitle colors"/,
    /voiceSelectionTitle: "Codex 音色"/,
    /voiceSelectionTitle: "Codex voice"/,
  ]);
});

test("cinematic motion keeps its original density and timing without hidden legacy loops", () => {
  assertMatches(frontend, [
    /const FORMATION_DURATION = 3200/,
    /for \(let y = 0; y < sample\.height; y \+= 7\)/,
    /for \(let x = 0; x < sample\.width; x \+= 7\)/,
    /Math\.random\(\) > \.82/,
    /requestAnimationFrame\(drawParticleField\)/,
    /matchMedia\("\(prefers-reduced-motion: reduce\)"\)/,
  ]);
  assert.doesNotMatch(frontend, /MAX_VISUAL_PARTICLES|PARTICLE_FRAME_INTERVAL/);
  for (const legacy of [
    /class="brand"/,
    /class="status"/,
    /<canvas id="wave"/,
    /<aside class="workers"/,
    /<section class="dialogue/,
    /workerStates/,
    /function setWorker/,
    /function drawWave/,
  ]) assert.doesNotMatch(frontend, legacy);

  const shardBlock = frontend.match(/const armorShardSpecs = \[([\s\S]*?)\] as const;/)?.[1] ?? "";
  assert.equal(shardBlock.match(/"polygon/g)?.length, 19);
  assert.match(styles, /\.assembly-orbits/);
  assert.doesNotMatch(styles, /\.workers|\.dialogue|#wave/);
  assert.match(styles, /prefers-reduced-motion:reduce[\s\S]*#particle-field/);
});

test("Jarvis eyes blink and change energy color with the interaction state", () => {
  assertMatches(frontend, [
    /class="eye-system"[^>]*aria-hidden="true"/,
    /class="jarvis-eye eye-left"/,
    /class="jarvis-eye eye-right"/,
  ]);
  assertMatches(styles, [
    /\.shell\{[^}]*--eye-rgb:/,
    /\.shell\[data-mode=working\]\{[^}]*--eye-rgb:255,155,47/,
    /\.shell\[data-mode=stopped\]\{[^}]*--eye-rgb:255,73,62/,
    /\.eye-system\{[^}]*transition:filter \.28s,opacity \.28s,transform \.1s linear[^}]*mix-blend-mode:normal/,
    /\.jarvis-eye\{[^}]*top:48\.2422%[^}]*height:3\.9063%[^}]*background:transparent/,
    /\.jarvis-eye::before\{[^}]*inset:0[^}]*background:rgb\(var\(--eye-rgb\)\)[^}]*mix-blend-mode:hue[^}]*mask-image:radial-gradient/,
    /\.eye-left\{[^}]*left:24\.8047%[^}]*width:13\.1836%[^}]*clip-path:polygon\(1\.48% 0,0 16\.67%,16\.3% 68\.3%,91\.1% 98\.3%,99\.3% 83\.3%\)/,
    /\.eye-right\{[^}]*right:25\.1953%[^}]*width:13\.0859%[^}]*clip-path:polygon\(98\.5% 0,0 85%,4\.5% 98\.3%,68\.7% 78\.3%,88\.8% 50%\)/,
    /\.jarvis-eye::after\{[^}]*background:linear-gradient\(180deg,rgba\(2,8,12,\.98\),rgba\(7,24,31,\.96\)\)[^}]*animation:eye-blink/,
    /\.shell\.is-forming \.eye-system\{[^}]*animation:eye-system-materialize 3\.2s[^}]*both/,
    /@keyframes eye-blink/,
    /@keyframes eye-system-materialize\{[^}]*opacity:0[^}]*translate\(-50%,-50%\) scale\(\.91\)[\s\S]*scale\(var\(--voice-pulse\)\)/,
    /prefers-reduced-motion:reduce[\s\S]*\.jarvis-eye/,
  ]);
  assert.doesNotMatch(styles, /eye-spark|mix-blend-mode:color|rgba\(255,255,255,\.92\)|width:20\.5%;height:4\.4%|transform:scaleY\(\.08\)/);
});

test("remote speech drives the jaw with an accessible reduced-motion fallback", () => {
  assertMatches(frontend, [
    /class="jaw-cavity"[^>]*aria-hidden="true"/,
    /id="jarvis-jaw" class="helmet-jaw"[^>]*aria-hidden="true"/,
    /getByteFrequencyData/,
    /speechFrame\(remoteAnalyser/,
  ]);
  assert.doesNotMatch(frontend, /speechFrame\(microphoneAnalyser/);
  assertMatches(styles, [
    /\.helmet-jaw\{[^}]*clip-path:polygon/,
    /\.jaw-cavity\{[^}]*clip-path:polygon/,
    /prefers-reduced-motion:reduce[\s\S]*\.helmet-jaw/,
  ]);
});

test("frameless controls and settings remain compact and keyboard reachable", () => {
  assertMatches(frontend, [
    /id="window-drag-handle" class="window-drag-handle"/,
    /<header class="history-header" data-window-drag-surface>/,
    /<header class="settings-header" data-window-drag-surface>/,
    /id="settings-dialog" class="settings-dialog" tabindex="-1"/,
    /id="mic"[^>]*data-i18n-aria-label="voiceControl"[^>]*aria-label=/,
    /id="stop"[^>]*data-i18n-aria-label="stop"[^>]*aria-label=/,
    /<footer class="settings-actions">/,
    /settings\.focus\(\{ preventScroll: true \}\)/,
    /quitButton\.textContent = "✓"/,
    /quitButton\.setAttribute\("aria-label", t\("confirmQuit"\)\)/,
    /target\?\.closest\("button, input, select, textarea, a, label"\)/,
    /target\?\.closest\("\.window-drag-handle, \.character-rig, \[data-window-drag-surface\]"\)/,
  ]);
  assertMatches(styles, [
    /\.settings-dialog\{[^}]*height:min\(74vh,590px\)[^}]*max-height:calc\(100vh - 96px\)/,
    /\.settings-dialog::backdrop\{[^}]*background:transparent/,
    /\.settings-body\{[^}]*overflow-y:auto/,
    /\.settings-actions\{[^}]*margin:0 12px 12px[^}]*padding:6px 8px[^}]*border:1px solid rgba\(55,193,227,\.3\)[^}]*border-radius:10px/,
    /\.settings-actions button\{[^}]*min-height:30px[^}]*padding:5px 9px/,
    /\.window-drag-handle\{[^}]*pointer-events:auto/,
    /\[data-window-drag-surface\]\{[^}]*cursor:grab[^}]*user-select:none/,
  ]);
  assert.doesNotMatch(frontend, /class="wide"[^>]*><dt data-i18n="workspace"/);
  assert.equal(tauriConfig.app.windows[0].minWidth, 900);
  assert.equal(tauriConfig.app.windows[0].minHeight, 600);
});

test("a quarter-area compact scene keeps Jarvis, voice control, and a restore control", () => {
  assertMatches(frontend, [
    /type SceneMode = "full" \| "compact"/,
    /id="scene-toggle"[^>]*data-i18n-aria-label="compactScene"/,
    /class="scene-icon scene-icon-compact"/,
    /class="scene-icon scene-icon-restore"/,
    /invoke<SceneMode>\("toggle_compact_scene"\)/,
    /setSceneMode\(state\.sceneMode\);\s*sceneToggleButton\.addEventListener/,
    /const previousSceneMode = state\.sceneMode;\s*const nextSceneMode: SceneMode = previousSceneMode === "compact" \? "full" : "compact";\s*if \(!currentWindow\) \{\s*setSceneMode\(nextSceneMode\);\s*return;\s*\}/,
    /if \(nextSceneMode === "compact"\) setSceneMode\(nextSceneMode\);\s*try \{\s*const appliedSceneMode = await invoke<SceneMode>\("toggle_compact_scene"\)/,
    /if \(appliedSceneMode !== nextSceneMode\) void applyBackendSceneMode\(appliedSceneMode\)/,
    /catch \(error\) \{\s*setSceneMode\(previousSceneMode\)/,
    /await invoke<SceneMode>\("settle_scene_window"\)/,
    /listen<SceneMode>\("jarvis-scene-mode"/,
    /invoke<SceneMode>\("current_scene_mode"\)/,
    /for \(const area of \[characterRig, hoverControls, settingsButton, sceneToggleButton, windowControls\]\)/,
    /data-scene/,
  ]);
  assertMatches(backend, [
    /enum SceneMode/,
    /compact_scene: AtomicBool/,
    /LogicalSize::new\(550\.0, 380\.0\)/,
    /LogicalSize::new\(1100\.0, 760\.0\)/,
    /fn centered_scene_position/,
    /window\s*\.outer_position\(\)/,
    /window\.outer_size\(\)/,
    /window\.scale_factor\(\)/,
    /window\.set_position\(centered_position\)/,
    /fn set_scene_window_frame/,
    /async fn set_scene_webview_alpha/,
    /webview\.setAlphaValue\(alpha\)/,
    /thread_local!\s*\{[\s\S]*?SCENE_SNAPSHOT_OVERLAY/,
    /fn show_scene_snapshot_overlay/,
    /WKWebView/,
    /takeSnapshotWithConfiguration_completionHandler/,
    /NSImageView::imageViewWithImage/,
    /NSWindow::initWithContentRect_styleMask_backing_defer/,
    /overlay\.orderWindow_relativeTo\(\s*NSWindowOrderingMode::Above,\s*native_window\.windowNumber\(\),?\s*\)/,
    /native_window\.setFrame_display\(frame, true\)/,
    /fn prepare_scene_window_resize/,
    /set_scene_webview_alpha\(&window, 0\.0\)\.await/,
    /let atomically_resized = set_scene_window_frame\(&window, target_size\)\.is_ok\(\)/,
    /if !atomically_resized \{\s*let _ = window\.set_size\(target_size\);\s*if let Some\(centered_position\) = centered_position \{\s*let _ = window\.set_position\(centered_position\);/,
    /fn settle_scene_window/,
    /fn finish_scene_window_resize/,
    /finished_webview\.takeSnapshotWithConfiguration_completionHandler/,
    /const SCENE_LIVE_SURFACE_PRIME_ALPHA: f64 = 0\.01/,
    /const SCENE_LIVE_SURFACE_HANDOFF_DELAY_MS: u64 = 50/,
    /hide_scene_snapshot_overlay\(\)/,
    /primed_webview\.setAlphaValue\(SCENE_LIVE_SURFACE_PRIME_ALPHA\);\s*if let Ok\(mut sender\) = finished_tx\.lock\(\)/,
    /tokio::time::sleep\(Duration::from_millis\(\s*SCENE_LIVE_SURFACE_HANDOFF_DELAY_MS\s*,?\s*\)\)\s*\.await;[\s\S]*?set_scene_webview_alpha\(&window, 1\.0\)\.await\?;[\s\S]*?app\.run_on_main_thread\(move \|\| \{\s*hide_scene_snapshot_overlay\(\)/,
    /let mode = if state\.compact_scene\.load\(Ordering::SeqCst\) \{\s*SceneMode::Compact\s*\} else \{\s*SceneMode::Full\s*\}/,
    /let \(settled_tx, settled_rx\) = oneshot::channel::<Result<\(\), String>>\(\)/,
    /resize_scene_window\(&app_handle, mode\)/,
    /settled_rx\.await/,
    /fn set_scene_mode[\s\S]*?let _ = app_handle\.emit\("jarvis-scene-mode", mode\)/,
    /"tray-compact"/,
    /"jarvis-scene-mode"/,
    /fn current_scene_mode/,
    /fn toggle_compact_scene/,
    /紧凑场景/,
    /Compact scene/,
  ]);
  assertMatches(styles, [
    /\.shell\[data-scene="compact"\]\{[^}]*min-width:0[^}]*min-height:0/,
    /\.shell\[data-scene="compact"\] \.topbar/,
    /\.shell\[data-scene="compact"\] \.history-trigger/,
    /\.shell\[data-scene="compact"\] \.command/,
    /\.shell\[data-scene="compact"\] \.stop/,
    /\.shell\[data-scene="compact"\] \.window-drag-handle/,
    /\.shell\[data-scene="compact"\] #approval/,
    /\.shell\[data-scene="compact"\] \.settings-dialog/,
    /\.shell\[data-scene="compact"\]\{[^}]*--rig-height:min\(72vh,273\.6px\)[^}]*--rig-half-height:min\(36vh,136\.8px\)[^}]*--compact-character-half-width:min\(24vh,91\.2px\)/,
    /\.shell\[data-scene="compact"\] #scene-toggle\{[^}]*left:calc\(50% \+ var\(--compact-character-half-width\) \+ 10px\)[^}]*right:auto[^}]*top:calc\(50% - var\(--rig-half-height\) \+ 8px\)[^}]*opacity:0[^}]*pointer-events:none/,
    /\.shell\[data-scene="compact"\]:hover #scene-toggle,[^}]*\.shell\[data-scene="compact"\] #scene-toggle:focus-visible\{[^}]*opacity:\.86[^}]*pointer-events:auto/,
    /\.shell\[data-scene="full"\] \.scene-icon-restore,[^}]*\.shell\[data-scene="compact"\] \.scene-icon-compact\{display:none\}/,
    /--scene-transition-easing:cubic-bezier\(\.4,0,\.2,1\)/,
    /\.character-rig\{[^}]*inset:0[^}]*margin:auto[^}]*transform:none/,
    /\.character-rig\{[^}]*transition:[^}]*width var\(--scene-transition-duration\) var\(--scene-transition-easing\)[^}]*height var\(--scene-transition-duration\) var\(--scene-transition-easing\)/,
    /\.shell\[data-scene-transition\] \.character-rig\{animation-play-state:paused/,
    /#particle-field\{[^}]*opacity:1[^}]*transition:opacity \.1s ease/,
    /\.shell\[data-scene-transition\] #particle-field\{opacity:0\}/,
    /#scene-toggle\{[^}]*padding:0[^}]*display:grid[^}]*place-items:center[^}]*line-height:0[^}]*opacity:0[^}]*pointer-events:none/,
    /\.shell\[data-scene="full"\]:has\(\.character-rig:hover\) #scene-toggle,[^}]*\.shell\[data-scene="full"\]\.controls-visible #scene-toggle,[^}]*\.shell\[data-scene="full"\] #scene-toggle:focus-visible\{[^}]*opacity:1[^}]*pointer-events:auto/,
    /#scene-toggle svg\{[^}]*display:block[^}]*margin:0/,
    /\.mic\{[^}]*left:calc\(50% - var\(--rig-half-width\)\)[^}]*top:calc\(100% - var\(--dock-bottom\) - 56px\)[^}]*bottom:auto[^}]*transition:[^}]*left var\(--scene-transition-duration\) var\(--scene-transition-easing\)[^}]*top var\(--scene-transition-duration\) var\(--scene-transition-easing\)/,
    /\.shell\[data-scene-transition\] \.controls\{[^}]*transition:opacity var\(--scene-transition-duration\) var\(--scene-transition-easing\)/,
    /\.shell\[data-scene="compact"\] \.mic\{[^}]*left:calc\(50% - 28px\)[^}]*top:calc\(50% \+ var\(--rig-half-height\) - 21px\)[^}]*opacity:0[^}]*pointer-events:none/,
    /\.shell\[data-scene="compact"\]:hover \.mic,[^}]*\.shell\[data-scene="compact"\]\.controls-visible \.mic,[^}]*\.shell\[data-scene="compact"\] \.mic:focus-visible\{[^}]*opacity:\.88[^}]*pointer-events:auto/,
  ]);
  assert.doesNotMatch(backend, /window\.center\(\)/);
  assert.doesNotMatch(backend, /animate_scene_window|SCENE_FRAME_INTERVAL_NS|scene_transition_ease|interpolate_scene_frame|MissedTickBehavior|scene_animation_generation/);
  assert.doesNotMatch(backend, /setFrame_display\(frame, false\)/);
  assert.doesNotMatch(backend, /revealed_webview\.setAlphaValue\(1\.0\)/);
  assert.equal(backend.match(/setFrame_display/g)?.length, 1);
  assert.equal(backend.match(/takeSnapshotWithConfiguration_completionHandler/g)?.length, 2);
  assert.match(cargoManifest, /objc2-app-kit[^\n]*features = \[[^\]]*"NSImage"[^\]]*"NSImageView"[^\]]*"NSView"[^\]]*"NSWindow"/);
  assert.match(cargoManifest, /objc2-web-kit[^\n]*features = \[[^\]]*"WKSnapshotConfiguration"[^\]]*"WKWebView"/);
  assert.doesNotMatch(styles, /\.shell\[data-scene="compact"\] \.character-rig\{top:43%\}/);
  assert.doesNotMatch(styles, /@keyframes (?:minimal-character-float|gesture-[^{]+)\{[^}]*translate\([^)]*%/);
  assert.doesNotMatch(styles, /@keyframes scene-(?:contract|expand)/);
  assert.match(frontend, /const SCENE_TRANSITION_MS = 420/);
  assert.match(frontend, /function beginSceneTransition\(nextMode: SceneMode\)/);
  assert.match(frontend, /await invoke<SceneMode>\("prepare_scene_window_resize"\)/);
  assert.match(frontend, /async function waitForSceneViewport\(mode: SceneMode\)/);
  assert.match(frontend, /window\.addEventListener\("resize", inspectViewport\)/);
  assert.match(frontend, /async function resizeSceneWindow\(nextMode: SceneMode, beforeReveal\?: \(\) => void\)/);
  assert.match(frontend, /const preparedMode = await prepareSceneWindowResize\(\);[\s\S]*?const appliedMode = await settleSceneWindow\(\);/);
  assert.match(frontend, /await waitForSceneViewport\(nextMode\);\s*beforeReveal\?\.\(\);[\s\S]*?void characterRig\.clientWidth;\s*try\s*\{\s*await invoke\("finish_scene_window_resize"\);/);
  assert.doesNotMatch(frontend, /function nextScenePaint\(\)/);
  assert.match(frontend, /if \(nextMode === "compact"\) \{\s*if \(!await resizeSceneWindow\(nextMode\)\) return;[\s\S]*?prepareVisualParticlesForCurrentScene\(\);/);
  assert.match(frontend, /async function completeSceneTransition\(nextMode: SceneMode\)[\s\S]*?sceneToggleButton\.disabled = false;\s*if \(nextMode === "compact"\) scheduleControlsHide\(\);/);
  assert.match(frontend, /async function applyBackendSceneMode\(nextMode: SceneMode\)[\s\S]*?if \(state\.sceneMode === "compact" && nextMode === "full"\) \{[\s\S]*?if \(!await resizeSceneWindow\(nextMode, \(\) => setSceneMode\(nextMode\)\)\) return;/);
  assert.match(frontend, /function prepareVisualParticlesForCurrentScene\(\) \{\s*if \(particleResizeTimer !== undefined\) window\.clearTimeout\(particleResizeTimer\);\s*particleResizeTimer = undefined;\s*prepareVisualParticles\(\);\s*\}/);
  assert.match(frontend, /}, SCENE_TRANSITION_MS\);/);
  assert.doesNotMatch(frontend, /createSceneHandoff|cloneNode\(true\)|data-scene-handoff/);
  assert.doesNotMatch(styles, /scene-handoff|data-scene-resize/);
  assert.doesNotMatch(styles, /\.shell\[data-scene="compact"\] \.mic\{[^}]*translateX/);
  assert.doesNotMatch(styles, /\.shell\[data-scene="compact"\] \.mic\.active\{[^}]*pointer-events:auto/);
  assert.doesNotMatch(frontend, /\n  setSceneMode\(nextSceneMode\);\n  try \{/);
  assert.match(frontend, /if \(shell\.hasAttribute\("data-scene-transition"\)\) \{\s*requestAnimationFrame\(drawParticleField\);\s*return;/);
  assert.doesNotMatch(backend, /fn toggle_scene_mode[\s\S]*?raise_jarvis_window\(app\);[\s\S]*?mode\s*\}/);
  assert.doesNotMatch(styles, /\.shell\[data-scene="compact"\] #scene-toggle,\s*\.shell\[data-scene="compact"\] #approval/);
  assertMatches(localization, [
    /compactScene: "进入紧凑场景"/,
    /compactScene: "Enter compact scene"/,
    /restoreFullScene: "恢复完整场景"/,
    /restoreFullScene: "Restore full scene"/,
  ]);
  assertMatches(architecture, [
    /independent native source-snapshot\s+overlay/,
    /target snapshot callback is the post-resize render barrier/,
    /ADR-001/,
  ]);
  assertMatches(resizeDecision, [
    /WKWebView\s+`takeSnapshot/,
    /independent borderless `NSWindow`/,
    /second WKWebView snapshot at the target viewport/,
    /occluded WebView suspends `requestAnimationFrame`/,
    /native snapshot owns the visible pixels while the original\s+WKWebView is transparent/,
    /screen-composited recording/,
  ]);
});

test("the accessory app exposes a deterministic, task-grouped status-bar menu", () => {
  assert.match(infoPlist, /<key>LSUIElement<\/key>\s*<true\/>/);
  assertMatches(backend, [
    /ActivationPolicy::Accessory/,
    /Menu::with_items\(\s*app,\s*&\[\s*&show_item,\s*&wake_item,\s*&stop_item,\s*&primary_separator,\s*&compact_item,\s*&settings_item,\s*&quit_separator,\s*&quit_item/,
    /fn raise_jarvis_window_after_menu/,
    /sleep\(Duration::from_millis\(80\)\)\.await;\s*raise_jarvis_window\(&app\)/,
    /"tray-show" => raise_jarvis_window_after_menu\(app\)/,
    /show: "打开 Jarvis"/,
    /show: "Open Jarvis"/,
    /\.show_menu_on_left_click\(true\)/,
    /RunEvent::Reopen/,
    /raise_jarvis_window\(app_handle\)/,
    /Shortcut::new\(Some\(Modifiers::SUPER\), Code::KeyJ\)/,
  ]);
  assert.doesNotMatch(backend, /Submenu::with_items|tray-toggle|显示 \/ 隐藏 Jarvis|Show \/ Hide Jarvis|show_menu_on_left_click\(false\)/);
  assert.match(cargoManifest, /tauri-plugin-global-shortcut\s*=\s*"2\.3\.2"/);
  assert.equal(trayIcon.readUInt32BE(16), 36);
  assert.equal(trayIcon.readUInt32BE(20), 36);
  assert.equal(trayIcon[25], 6);
});

test("the app and audio listener share a simple Jarvis line icon", () => {
  assertMatches(appIconSource, [
    /viewBox="0 0 1024 1024"/,
    /id="jarvis-line-art"/,
    /stroke-linecap="round"/,
    /aria-label="Jarvis line-art helmet"/,
  ]);
  assert.doesNotMatch(appIconSource, /<image|base64|filter=/);
  assert.equal(appIcon.readUInt32BE(16), 512);
  assert.equal(appIcon.readUInt32BE(20), 512);
  assertMatches(wakeHelperInfo, [
    /<key>CFBundleIconFile<\/key>\s*<string>icon\.icns<\/string>/,
  ]);
  assertMatches(wakeBuildScript, [
    /resource_dir="\$app_dir\/Contents\/Resources"/,
    /mkdir -p "\$binary_dir" "\$resource_dir"/,
    /rm -f "\$resource_dir\/JarvisWakeListener\.icns"/,
    /cp "\$project_dir\/src-tauri\/icons\/icon\.icns" "\$resource_dir\/icon\.icns"/,
  ]);
});

test("secondary launches reuse the existing app and cleanup preserves the launcher bundle", () => {
  assertMatches(backend, [
    /fn should_raise_second_instance\(arguments: &\[String\]\) -> bool/,
    /tauri_plugin_single_instance::init\(\s*\|app, arguments, _cwd\|/,
    /if should_raise_second_instance\(&arguments\) \{\s*raise_jarvis_window\(app\);\s*\}/,
  ]);
  assert.match(
    backend,
    /let mut builder = tauri::Builder::default\(\);[\s\S]*?builder = builder\.plugin\(tauri_plugin_single_instance::init[\s\S]*?let app = builder\s*\.manage\(AppState/,
  );
  assert.match(cargoManifest, /tauri-plugin-single-instance\s*=\s*"2\.4\.3"/);
  assertMatches(agentsInstructions, [
    /~\/\.local\/bin\/jarvis/,
    /src-tauri\/target\/release\/bundle\/macos\/Jarvis Codex\.app/,
    /Do not delete either launcher dependency during cleanup/,
  ]);
});

test("localized status-bar copy and renderer copy stay synchronized", () => {
  assertMatches(frontend, [
    /from "\.\/i18n"/,
    /class="language-switch"/,
    /const localizedRuntimeCopy = new Map/,
    /refreshLocalizedRuntimeCopy\(\)/,
  ]);
  assertMatches(backend, [
    /fn set_app_language/,
    /APP_LANGUAGE_ENGLISH\.store/,
    /tray_menu_items/,
    /\.set_text\(copy\.show\)/,
  ]);
  assert.match(localization, /export const LANGUAGE_KEY = "jarvis\.language"/);
  assert.doesNotMatch(frontend.replaceAll("中文", ""), /[\u4e00-\u9fff]/);
});

test("Codex failures leave working mode without repetitive filler", () => {
  assertMatches(frontend, [
    /method === "error"/,
    /params\?\.turn\?\.status === "failed"/,
    /failAgentTurn/,
  ]);
  assert.match(backend, /Do not say generic waiting or checking filler/);
});
