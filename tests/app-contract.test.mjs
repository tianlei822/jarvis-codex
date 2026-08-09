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
const entitlements = await read("../src-tauri/Entitlements.plist");
const helperEntitlements = await read("../src-tauri/wake-helper/Entitlements.plist");
const infoPlist = await read("../src-tauri/Info.plist");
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
  assert.doesNotMatch(frontend, /invoke\("set_autostart", \{ enabled: true \}\)/);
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
    /function discardDuplicateLiveTranscript/,
    /updateLiveLyric\("jarvis", agentMessageBuffer, "agent"\)/,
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
  ]);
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
    /\.eye-system\{[^}]*mix-blend-mode:normal/,
    /\.jarvis-eye\{[^}]*top:49\.6%[^}]*width:19\.1%[^}]*height:3\.8%[^}]*background:transparent/,
    /\.jarvis-eye::before\{[^}]*inset:10% 6% 14%[^}]*background:rgb\(var\(--eye-rgb\)\)[^}]*mix-blend-mode:hue[^}]*mask-image:radial-gradient/,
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
    /id="settings-dialog" class="settings-dialog" tabindex="-1"/,
    /id="mic"[^>]*data-i18n-aria-label="voiceControl"[^>]*aria-label=/,
    /id="stop"[^>]*data-i18n-aria-label="stop"[^>]*aria-label=/,
    /<footer class="settings-actions">/,
    /settings\.focus\(\{ preventScroll: true \}\)/,
    /quitButton\.textContent = "✓"/,
    /quitButton\.setAttribute\("aria-label", t\("confirmQuit"\)\)/,
  ]);
  assertMatches(styles, [
    /\.settings-dialog::backdrop\{[^}]*background:transparent/,
    /\.settings-body\{[^}]*overflow-y:auto/,
    /\.window-drag-handle\{[^}]*pointer-events:auto/,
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
    /fn set_scene_window_alpha/,
    /native_window\.setAlphaValue\(alpha\)/,
    /set_scene_window_alpha\(&window, 0\.0\)/,
    /native_window\.setFrame_display\(frame, true\)/,
    /let atomically_resized = set_scene_window_frame\(&window, target_size\)\.is_ok\(\)/,
    /if !atomically_resized \{\s*let _ = window\.set_size\(target_size\);\s*if let Some\(centered_position\) = centered_position \{\s*let _ = window\.set_position\(centered_position\);/,
    /fn settle_scene_window/,
    /fn finish_scene_window_resize/,
    /set_scene_window_alpha\(&window, 1\.0\)/,
    /let mode = if state\.compact_scene\.load\(Ordering::SeqCst\) \{\s*SceneMode::Compact\s*\} else \{\s*SceneMode::Full\s*\}/,
    /let \(settled_tx, settled_rx\) = oneshot::channel::<\(\)>\(\)/,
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
    /\.shell\[data-scene="compact"\] \.mic\{[^}]*left:50%[^}]*top:calc\(50% \+ var\(--rig-half-height\) - 21px\)[^}]*bottom:auto[^}]*pointer-events:auto/,
  ]);
  assert.doesNotMatch(backend, /window\.center\(\)/);
  assert.doesNotMatch(backend, /animate_scene_window|SCENE_FRAME_INTERVAL_NS|scene_transition_ease|interpolate_scene_frame|MissedTickBehavior|scene_animation_generation/);
  assert.doesNotMatch(backend, /setFrame_display\(frame, false\)/);
  assert.equal(backend.match(/setFrame_display/g)?.length, 1);
  assert.match(cargoManifest, /objc2-app-kit[^\n]*features = \[[^\]]*"NSResponder"[^\]]*"NSWindow"/);
  assert.doesNotMatch(cargoManifest, /objc2-app-kit[^\n]*features = \[[^\]]*"NSView"/);
  assert.doesNotMatch(styles, /\.shell\[data-scene="compact"\] \.character-rig\{top:43%\}/);
  assert.doesNotMatch(styles, /@keyframes (?:minimal-character-float|gesture-[^{]+)\{[^}]*translate\([^)]*%/);
  assert.doesNotMatch(styles, /@keyframes scene-(?:contract|expand)/);
  assert.match(frontend, /const SCENE_TRANSITION_MS = 420/);
  assert.match(frontend, /function beginSceneTransition\(nextMode: SceneMode\)/);
  assert.match(frontend, /function nextScenePaint\(\) \{\s*return new Promise<void>\(\(resolve\) => requestAnimationFrame\(\(\) => resolve\(\)\)\);\s*\}/);
  assert.match(frontend, /const SCENE_RESIZE_FADE_FALLBACK_MS = 80/);
  assert.match(frontend, /const avatarWindow = \$<HTMLElement>\("\.avatar-window"\)/);
  assert.match(frontend, /async function resizeSceneWindowWithContentHidden\(nextMode: SceneMode\)/);
  assert.match(frontend, /avatarWindow\.addEventListener\("transitionend", finish, \{ once: true \}\)/);
  assert.match(frontend, /window\.setTimeout\(finish, SCENE_RESIZE_FADE_FALLBACK_MS\)/);
  assert.match(frontend, /shell\.setAttribute\("data-scene-resize", nextMode\);\s*await waitForSceneResizeFade\(\);\s*const appliedMode = await settleSceneWindow\(\);[\s\S]*?await nextScenePaint\(\);\s*await nextScenePaint\(\);\s*await invoke\("finish_scene_window_resize"\);/);
  assert.match(frontend, /if \(nextMode === "compact"\) \{\s*if \(!await resizeSceneWindowWithContentHidden\(nextMode\)\) return;[\s\S]*?prepareVisualParticlesForCurrentScene\(\);/);
  assert.match(frontend, /async function applyBackendSceneMode\(nextMode: SceneMode\)[\s\S]*?if \(state\.sceneMode === "compact" && nextMode === "full"\) \{[\s\S]*?if \(!await resizeSceneWindowWithContentHidden\(nextMode\)\) return;[\s\S]*?setSceneMode\(nextMode\);/);
  assert.match(frontend, /function prepareVisualParticlesForCurrentScene\(\) \{\s*if \(particleResizeTimer !== undefined\) window\.clearTimeout\(particleResizeTimer\);\s*particleResizeTimer = undefined;\s*prepareVisualParticles\(\);\s*\}/);
  assert.match(frontend, /}, SCENE_TRANSITION_MS\);/);
  assert.match(styles, /\.avatar-window\{[^}]*opacity:1[^}]*transition:opacity \.12s ease/);
  assert.match(styles, /\.shell\[data-scene-resize\] \.avatar-window\{opacity:0;transition:opacity \.03s ease\}/);
  assert.doesNotMatch(styles, /\.shell::after|data-scene-resize\]::after/);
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
});

test("the accessory app exposes a deterministic, task-grouped status-bar menu", () => {
  assert.match(infoPlist, /<key>LSUIElement<\/key>\s*<true\/>/);
  assertMatches(backend, [
    /ActivationPolicy::Accessory/,
    /Menu::with_items\(\s*app,\s*&\[\s*&show_item,\s*&wake_item,\s*&stop_item,\s*&primary_separator,\s*&compact_item,\s*&settings_item,\s*&quit_separator,\s*&quit_item/,
    /"tray-show" => raise_jarvis_window\(app\)/,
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
