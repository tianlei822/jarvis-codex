import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const frontend = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
const localization = await readFile(new URL("../src/i18n.ts", import.meta.url), "utf8");
const styles = await readFile(new URL("../src/style.css", import.meta.url), "utf8");
const backend = await readFile(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
const cargoManifest = await readFile(
  new URL("../src-tauri/Cargo.toml", import.meta.url),
  "utf8",
);
const tauriConfig = JSON.parse(
  await readFile(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"),
);
const wakeHelper = await readFile(
  new URL("../src-tauri/wake-helper/JarvisWakeListener.swift", import.meta.url),
  "utf8",
);
const entitlements = await readFile(
  new URL("../src-tauri/Entitlements.plist", import.meta.url),
  "utf8",
);
const helperEntitlements = await readFile(
  new URL("../src-tauri/wake-helper/Entitlements.plist", import.meta.url),
  "utf8",
);
const infoPlist = await readFile(
  new URL("../src-tauri/Info.plist", import.meta.url),
  "utf8",
);
const trayIcon = await readFile(
  new URL("../src-tauri/icons/tray-template.png", import.meta.url),
);

test("Voice uses Codex app-server V3 WebRTC directly", () => {
  assert.match(backend, /"version":\s*"v3"/);
  assert.match(backend, /"transport":\s*\{"type":\s*"webrtc"/);
  assert.match(backend, /"app-server",\s*"--enable",\s*"realtime_conversation",\s*"--stdio"/);
  assert.doesNotMatch(frontend, /OPENAI_API_KEY|ChatGPT.*button|hotkey/i);
});

test("wake phrase opens the same direct Voice path", () => {
  assert.match(frontend, /listen<WakeEvent>\("jarvis-wake"/);
  assert.match(frontend, /void startDirectVoice\(\{ coldStart: payload\.cold === true \}\)/);
  assert.match(frontend, /const attempts = coldStart \? 6 : 1/);
  assert.match(frontend, /requestAnimationFrame\(\(\) => requestAnimationFrame/);
  assert.match(frontend, /recoverableColdStartError/);
  assert.match(backend, /"--host-app"/);
  assert.match(wakeHelper, /NSWorkspace\.shared\.openApplication/);
  assert.match(wakeHelper, /configuration\.arguments\s*=\s*\["--jarvis-wake"\]/);
  assert.match(frontend, /consume_cold_wake/);
  assert.match(backend, /AVAudioEngine releases the input device asynchronously/);
  assert.match(backend, /matches!\(authorization, "denied" \| "restricted"\)/);
  assert.match(backend, /requestAccessForMediaType_completionHandler/);
  assert.match(frontend, /request_microphone_permission/);
  assert.match(frontend, /startup_is_background/);
  assert.match(entitlements, /com\.apple\.security\.device\.audio-input/);
  assert.match(helperEntitlements, /com\.apple\.security\.device\.audio-input/);
  assert.match(backend, /tauri_plugin_autostart/);
  assert.match(frontend, /onCloseRequested/);
  assert.match(wakeHelper, /"--test-wake"/);
});

test("login autostart stays disabled until the user opts in", () => {
  assert.match(frontend, /const AUTOSTART_POLICY_KEY = "jarvis\.autostartPolicy:v1"/);
  assert.match(frontend, /localStorage\.getItem\(AUTOSTART_POLICY_KEY\) === null/);
  assert.match(frontend, /invoke\("set_autostart", \{ enabled: false \}\)/);
  assert.match(frontend, /localStorage\.setItem\(AUTOSTART_POLICY_KEY, "manual"\)/);
  assert.doesNotMatch(frontend, /invoke\("set_autostart", \{ enabled: true \}\)/);
});

test("STOP suppresses transcript-tail handoffs and interrupts late turns", () => {
  assert.match(backend, /"flushTranscriptTailOnSessionEnd":\s*false/);
  assert.match(backend, /for _ in 0\.\.6/);
  assert.match(backend, /"turn\/interrupt"/);
});

test("text input can join the active Voice conversation", () => {
  assert.match(frontend, /append_codex_voice_text/);
  assert.match(backend, /"thread\/realtime\/appendText"/);
});

test("production configuration persists workspace and resumes threads", () => {
  assert.match(frontend, /jarvis\.workspace/);
  assert.match(frontend, /jarvis\.threadId:/);
  assert.match(backend, /"thread\/resume"/);
  assert.match(backend, /validated_workspace/);
  assert.match(wakeHelper, /requiresOnDeviceRecognition = true/);
});

test("user can create a fresh Codex thread without deleting history", () => {
  assert.match(frontend, /id="new-thread"/);
  assert.match(frontend, /threadId:\s*null/);
  assert.match(frontend, /invoke<Session>\("start_jarvis"/);
  assert.match(frontend, /freshSession\.threadId/);
  assert.match(localization, /原线程仍保留在 Codex 历史记录中/);
});

test("conversation history streams into a scrollable holographic HUD", () => {
  assert.match(frontend, /id="history-trigger"[^>]*aria-controls="history-hud"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(frontend, /id="history-toggle"/);
  assert.match(frontend, /id="history-backdrop"[^>]*aria-hidden="true"/);
  assert.match(frontend, /id="history-hud"[^>]*role="dialog"[^>]*aria-modal="true"/);
  assert.match(frontend, /id="history-scroll"[^>]*role="log"/);
  assert.match(frontend, /function appendHistoryEntry/);
  assert.match(frontend, /function updateLiveHistory/);
  assert.match(frontend, /historyScroll\.scrollHeight - historyScroll\.scrollTop/);
  assert.match(frontend, /historyScroll\.scrollTo\(/);
  assert.match(frontend, /event\.key === "Escape"/);
  assert.match(frontend, /event\.key === "Tab"/);
  assert.match(frontend, /historyTrigger\.addEventListener\("click"/);
  assert.match(frontend, /historyBackdrop\.addEventListener\("click"/);
  assert.match(frontend, /const LYRIC_MAX_LINES = 5/);
  assert.match(frontend, /function syncLyricAges/);
  assert.match(frontend, /function settleLiveLyric/);
  assert.match(frontend, /function finalizeAgentLyric/);
  assert.match(frontend, /finalizeAgentLyric\(agentMessageBuffer\)/);
  assert.match(frontend, /finalizeAgentLyric\(text\)/);
  assert.doesNotMatch(frontend, /function ageLyrics/);
  assert.match(styles, /\.history-trigger\{[^}]*cursor:pointer/);
  assert.match(styles, /\.history-trigger\{[^}]*left:50%;bottom:132px/);
  assert.match(styles, /\.history-trigger\{[^}]*background:none;[^}]*border:0/);
  assert.match(styles, /\.lyric-line\[data-age="0"\]\{[^}]*opacity:1/);
  assert.match(styles, /\.lyric-line\[data-age="4"\]\{[^}]*opacity:\.18/);
  assert.match(styles, /\.shell\.history-open \.history-hud/);
  assert.match(styles, /\.history-hud\{[^}]*backdrop-filter:blur/);
  assert.match(styles, /\.history-backdrop\{[^}]*backdrop-filter:blur/);
  assert.match(styles, /\.history-hud\{[^}]*left:50%/);
});

test("Voice text echo reuses the submitted command subtitle", () => {
  assert.match(frontend, /pushLyric\("user", text, state\.directVoice\?\.voiceActive === true\)/);
  assert.match(frontend, /finalizedLyricByRole\[role\] !== trimmed/);
  assert.match(frontend, /finalizedHistoryByRole\[role\] !== trimmed/);
  assert.match(frontend, /delete finalizedLyricByRole\[role\]/);
  assert.match(frontend, /delete finalizedHistoryByRole\[role\]/);
});

test("long subtitles wrap without ellipsis clamping", () => {
  assert.doesNotMatch(styles, /-webkit-line-clamp/);
  assert.match(styles, /\.lyric-line\{[^}]*white-space:pre-wrap/);
  assert.match(styles, /\.lyric-line\{[^}]*overflow-wrap:anywhere/);
});

test("subtitle color palettes are configurable and persisted", () => {
  assert.match(frontend, /type SubtitlePalette = "dual" \| "ice" \| "amber" \| "mint"/);
  assert.match(frontend, /const SUBTITLE_PALETTE_KEY = "jarvis\.subtitlePalette"/);
  for (const palette of ["dual", "ice", "amber", "mint"]) {
    assert.match(frontend, new RegExp(`data-subtitle-palette="${palette}"`));
    assert.match(styles, new RegExp(`data-subtitle-palette="${palette}"`));
  }
  assert.match(frontend, /localStorage\.setItem\(SUBTITLE_PALETTE_KEY, palette\)/);
  assert.match(styles, /\.shell\[data-mode="working"\] \.lyric-line\[data-age="0"\]\{color:var\(--lyric-current\)/);
  assert.match(localization, /subtitlePaletteTitle: "字幕配色"/);
  assert.match(localization, /subtitlePaletteTitle: "Subtitle colors"/);
});

test("Codex voice choices load dynamically and persist for the next session", () => {
  assert.match(backend, /async fn list_codex_voices/);
  assert.match(backend, /"thread\/realtime\/listVoices"/);
  assert.doesNotMatch(backend, /const SUPPORTED: &\[&str\]/);
  assert.match(frontend, /const VOICE_KEY = "jarvis\.voice"/);
  assert.match(frontend, /id="voice-setting"/);
  assert.match(frontend, /invoke<VoiceCatalog>\("list_codex_voices"/);
  assert.match(frontend, /localStorage\.setItem\(VOICE_KEY, selectedVoice\)/);
  assert.match(frontend, /voice: selectedVoice/);
  assert.match(localization, /voiceSelectionTitle: "Codex 音色"/);
  assert.match(localization, /voiceSelectionTitle: "Codex voice"/);
  assert.match(styles, /\.voice-setting\{[^}]*grid-template-columns:auto 176px/);
});

test("settings and controls stay compact around Jarvis", () => {
  assert.match(styles, /\.settings-dialog::backdrop\{[^}]*background:transparent/);
  assert.match(styles, /\.settings-dialog\{[^}]*width:min\(520px/);
  assert.match(styles, /\.language-setting\{[^}]*grid-template-columns:auto 176px/);
  assert.match(styles, /\.language-switch button\{[^}]*min-height:28px/);
  assert.match(styles, /\.settings-header h2\{[^}]*font-size:16px/);
  assert.match(styles, /\.settings-status dd\{[^}]*font-size:11px/);
  assert.match(styles, /\.permission-setting span b\{[^}]*font-size:12px/);
  assert.match(styles, /\.settings-actions button\{[^}]*font-size:11px/);
  assert.match(styles, /\.window-controls\{[^}]*left:calc\(50% - 252px\);[^}]*gap:12px/);
  assert.match(styles, /#settings\{[^}]*left:calc\(50% \+ 196px\)/);
  assert.match(styles, /\.mic\{[^}]*left:calc\(50% - 252px\)/);
  assert.match(styles, /\.stop\{[^}]*left:calc\(50% \+ 196px\)/);
  assert.equal(tauriConfig.app.windows[0].width, 1100);
  assert.equal(tauriConfig.app.windows[0].height, 760);
  assert.equal(tauriConfig.app.windows[0].minWidth, 900);
  assert.equal(tauriConfig.app.windows[0].minHeight, 600);
});

test("quit confirmation stays inside the icon control", () => {
  assert.match(frontend, /quitButton\.textContent = "✓"/);
  assert.doesNotMatch(frontend, /quitButton\.textContent = t\("confirm"\)/);
  assert.match(frontend, /quitButton\.setAttribute\("aria-label", t\("confirmQuit"\)\)/);
});

test("Jarvis jaw follows remote speech spectrum with reduced-motion fallback", () => {
  assert.match(frontend, /class="jaw-cavity"[^>]*aria-hidden="true"/);
  assert.match(frontend, /id="jarvis-jaw" class="helmet-jaw"[^>]*aria-hidden="true"/);
  assert.match(frontend, /getByteFrequencyData/);
  assert.match(frontend, /speechFrame\(remoteAnalyser/);
  assert.doesNotMatch(frontend, /speechFrame\(microphoneAnalyser/);
  for (const property of ["--jaw-open", "--jaw-wide", "--jaw-round"]) {
    assert.match(frontend, new RegExp(`setProperty\\("${property}"`));
  }
  assert.match(styles, /\.helmet-jaw\{[^}]*clip-path:polygon/);
  assert.match(styles, /\.jaw-cavity\{[^}]*clip-path:polygon/);
  assert.match(styles, /prefers-reduced-motion:reduce[^}]*\.helmet-jaw/);
});

test("settings keep actions visible while long content scrolls independently", () => {
  assert.match(frontend, /id="settings-dialog" class="settings-dialog" tabindex="-1"/);
  assert.match(frontend, /id="settings-body" class="settings-body"/);
  assert.match(frontend, /<footer class="settings-actions">/);
  assert.match(styles, /\.settings-dialog\[open\]\{[^}]*grid-template-rows:auto minmax\(0,1fr\) auto/);
  assert.match(styles, /\.settings-body\{[^}]*overflow-y:auto/);
  assert.match(styles, /\.settings-actions\{[^}]*flex-shrink:0/);
  assert.match(frontend, /settings\.focus\(\{ preventScroll: true \}\)/);
  assert.match(frontend, /\("#settings-body"\) as HTMLElement\)\.scrollTop = 0/);
});

test("frameless window exposes reachable drag surfaces", () => {
  assert.match(frontend, /id="window-drag-handle" class="window-drag-handle"/);
  assert.match(frontend, /id="jarvis-character"[^>]*draggable="false"/);
  assert.match(frontend, /closest\("\.window-drag-handle, \.character-rig"\)/);
  assert.match(frontend, /event\.preventDefault\(\);\s*void currentWindow\.startDragging\(\)/);
  assert.match(styles, /\.window-drag-handle\{[^}]*pointer-events:auto/);
  assert.match(styles, /\.character-rig,.window-drag-handle\{[^}]*cursor:grab/);
});

test("macOS runs without a Dock icon and exposes tray quick commands", () => {
  assert.match(infoPlist, /<key>LSUIElement<\/key>\s*<true\/>/);
  assert.match(backend, /ActivationPolicy::Accessory/);
  for (const command of ["toggle", "wake", "stop", "settings", "quit"]) {
    assert.match(backend, new RegExp(`"tray-${command}"`));
  }
  assert.match(backend, /emit\("jarvis-tray-wake"/);
  assert.match(backend, /emit\("jarvis-tray-stop"/);
  assert.match(backend, /emit\("jarvis-tray-settings"/);
  assert.match(frontend, /listen\("jarvis-tray-wake"/);
  assert.match(frontend, /listen\("jarvis-tray-stop"/);
  assert.match(frontend, /listen\("jarvis-tray-settings"/);
  assert.match(frontend, /async function stopAllActivity/);
  assert.match(frontend, /async function openSettings/);
});

test("status-bar menu keeps only Wake, Stop, and More at the top level", () => {
  assert.match(backend, /menu::\{Menu, MenuItem, PredefinedMenuItem, Submenu\}/);
  assert.match(backend, /Submenu::with_items\(/);
  assert.match(backend, /Menu::with_items\(\s*app,\s*&\[&wake_item, &stop_item, &more_menu\]/);
  assert.match(backend, /more: tauri::menu::Submenu/);
  assert.match(backend, /\.set_text\(copy\.more\)/);
});

test("Command+J globally raises Jarvis without starting Voice", () => {
  assert.match(cargoManifest, /tauri-plugin-global-shortcut\s*=\s*"2\.3\.2"/);
  assert.match(backend, /Shortcut::new\(Some\(Modifiers::SUPER\), Code::KeyJ\)/);
  assert.match(backend, /event\.state\(\) == ShortcutState::Pressed/);
  assert.match(backend, /shortcut\.matches\(Modifiers::SUPER, Code::KeyJ\)/);
  assert.match(backend, /shortcut\.matches[\s\S]*raise_jarvis_window\(app\)/);
});

test("language setting keeps the renderer and status-bar menu in sync", () => {
  assert.match(frontend, /from "\.\/i18n"/);
  assert.match(frontend, /class="language-switch"/);
  assert.match(frontend, /data-language="zh"/);
  assert.match(frontend, /data-language="en"/);
  assert.match(frontend, /localStorage\.setItem\(LANGUAGE_KEY, language\)/);
  assert.match(frontend, /const localizedRuntimeCopy = new Map/);
  assert.match(frontend, /function setLocalizedText/);
  assert.match(frontend, /function refreshLocalizedRuntimeCopy/);
  assert.match(frontend, /refreshLocalizedRuntimeCopy\(\)/);
  assert.match(frontend, /invoke\("set_app_language", \{ language \}\)/);
  assert.match(backend, /fn set_app_language/);
  assert.match(backend, /fn localized_text/);
  assert.match(backend, /APP_LANGUAGE_ENGLISH\.store\(matches!\(language, AppLanguage::En\)/);
  assert.match(backend, /tray_menu_items/);
  assert.match(backend, /\.set_text\(copy\.toggle\)/);
  assert.match(backend, /\.set_text\(copy\.more\)/);
  assert.match(backend, /localized_text\(\s*"无法更新状态栏语言"/);
  assert.match(styles, /\.language-switch\{[^}]*display:grid/);
  assert.match(localization, /export const LANGUAGE_KEY = "jarvis\.language"/);
  assert.match(localization, /locale\.toLowerCase\(\)\.startsWith\("zh"\)/);
  assert.match(localization, /settings: "设置"/);
  assert.match(localization, /settings: "Settings"/);
  assert.doesNotMatch(frontend.replaceAll("中文", ""), /[\u4e00-\u9fff]/);
});

test("permission profiles are persisted and mapped by the trusted backend", () => {
  assert.match(frontend, /jarvis\.permissionMode/);
  assert.match(frontend, /type PermissionMode = "safe" \| "auto" \| "full"/);
  assert.match(frontend, /permissionMode,/);
  assert.match(backend, /enum PermissionMode/);
  assert.match(backend, /approval_policy: "on-request"/);
  assert.match(backend, /approval_policy: "never"/);
  assert.match(backend, /sandbox: "workspace-write"/);
  assert.match(backend, /sandbox: "danger-full-access"/);
  assert.match(backend, /existing\.permission_mode == permission_mode/);
});

test("wake activates the macOS app before focusing the Jarvis window", () => {
  assert.match(backend, /fn raise_jarvis_window/);
  assert.match(backend, /activateIgnoringOtherApps\(true\)/);
  assert.match(backend, /set_always_on_top\(true\)/);
  assert.match(backend, /set_always_on_top\(false\)/);
  assert.match(backend, /raise_jarvis_window\(&app\)/);
});

test("a hidden Jarvis window reopens from the macOS Dock", () => {
  assert.match(backend, /RunEvent::Reopen/);
  assert.match(backend, /raise_jarvis_window\(app_handle\)/);
});

test("the macOS status item uses a dedicated template icon", () => {
  assert.match(backend, /tauri::include_image!\("\.\/icons\/tray-template\.png"\)/);
  assert.match(backend, /icon_as_template\(true\)/);
  assert.doesNotMatch(backend, /default_window_icon\(\)/);
  assert.equal(trayIcon.readUInt32BE(16), 36);
  assert.equal(trayIcon.readUInt32BE(20), 36);
  assert.equal(trayIcon[25], 6);
});

test("Codex failures leave the working state and surface the error", () => {
  assert.match(frontend, /method === "error"/);
  assert.match(frontend, /params\?\.turn\?\.status === "failed"/);
  assert.match(frontend, /failAgentTurn/);
});

test("Voice avoids repetitive waiting filler during Codex handoffs", () => {
  assert.match(backend, /Do not say generic waiting or checking filler/);
});
