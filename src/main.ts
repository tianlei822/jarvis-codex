import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { initialLanguage, LANGUAGE_KEY, translate, type AppLanguage, type TranslationKey } from "./i18n";
import { CLOSED_JAW_POSE, advanceJawPose, targetJawPose, type JawPose, type SpeechFrame } from "./jaw-sync";
import {
  TranscriptDeduper,
  findTranscriptEntryToDiscard,
  shouldMirrorTranscriptToHistory,
  type TranscriptSource,
} from "./transcript-deduper";
import "./style.css";

type Mode = "booting" | "ready" | "voice-starting" | "listening" | "working" | "speaking" | "degraded" | "stopped";
type SceneMode = "full" | "compact";
type Message = { id?: number | string; method?: string; params?: any };
type Session = { threadId: string; cwd: string };
type DirectVoice = {
  codexConnected: boolean;
  voiceActive: boolean;
  phase: string;
  protocol: string;
  threadId?: string;
  realtimeSessionId?: string;
};
type WakeStatus = {
  enabled: boolean;
  ready: boolean;
  authorization: string;
};
type WakeEvent = {
  ok: boolean;
  error?: string;
  cold?: boolean;
};
type PermissionMode = "safe" | "auto" | "full";
type SubtitlePalette = "dual" | "ice" | "amber" | "mint";
type VoiceCatalog = { voices: string[]; defaultVoice: string };

const state = {
  mode: "booting" as Mode,
  session: null as Session | null,
  directVoice: null as DirectVoice | null,
  wake: null as WakeStatus | null,
  level: 0,
  manualStop: false,
  agentWorking: false,
  sceneMode: "full" as SceneMode,
};

const WORKSPACE_KEY = "jarvis.workspace";
const THREAD_KEY_PREFIX = "jarvis.threadId:";
const PERMISSION_KEY = "jarvis.permissionMode";
const AUTOSTART_KEY = "jarvis.autostart";
const AUTOSTART_POLICY_KEY = "jarvis.autostartPolicy:v1";
const SUBTITLE_PALETTE_KEY = "jarvis.subtitlePalette";
const VOICE_KEY = "jarvis.voice";
const FALLBACK_VOICE = "cove";
const SCENE_TRANSITION_MS = 420;
const SCENE_VIEWPORT_SETTLE_TIMEOUT_MS = 320;
const SCENE_VIEWPORT_SIZE: Record<SceneMode, { width: number; height: number }> = {
  full: { width: 1100, height: 760 },
  compact: { width: 550, height: 380 },
};
let appLanguage = initialLanguage();
const t = (key: TranslationKey, values?: Record<string, string | number>) =>
  translate(appLanguage, key, values);
const permissionLabelKeys: Record<PermissionMode, TranslationKey> = {
  safe: "permissionSafeLabel",
  auto: "permissionAutoLabel",
  full: "permissionFullLabel",
};
function storedPermissionMode(): PermissionMode {
  const value = localStorage.getItem(PERMISSION_KEY);
  // "full" is never persisted: it applies to the current run only and falls
  // back to "auto" on the next launch.
  return value === "safe" ? value : "auto";
}
function storedSubtitlePalette(): SubtitlePalette {
  const value = localStorage.getItem(SUBTITLE_PALETTE_KEY);
  return value === "ice" || value === "amber" || value === "mint" ? value : "dual";
}
let workspace = "";
let permissionMode = storedPermissionMode();
let subtitlePalette = storedSubtitlePalette();
let selectedVoice = localStorage.getItem(VOICE_KEY)?.trim() || FALLBACK_VOICE;
let voiceCatalogLoaded = false;
const savedThreadId = () => localStorage.getItem(`${THREAD_KEY_PREFIX}${workspace}`);
let peer: RTCPeerConnection | null = null;
let microphoneStream: MediaStream | null = null;
let remoteStream: MediaStream | null = null;
let audioContext: AudioContext | null = null;
let microphoneAnalyser: AnalyserNode | null = null;
let remoteAnalyser: AnalyserNode | null = null;
let userTranscriptBuffer = "";
let assistantTranscriptBuffer = "";
let agentMessageBuffer = "";
let finalizedAgentMessage = "";
let voiceStartInFlight = false;
let voiceRecoveryInFlight = false;
let recoverableColdStartError = false;
const voiceAudio = new Audio();
voiceAudio.autoplay = true;
const previewParams = new URLSearchParams(window.location.search);
const tauriInternals = (window as Window & { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__;
const currentWindow = typeof tauriInternals?.invoke === "function" ? getCurrentWindow() : null;
const previewModeValue = previewParams.get("preview");
const previewActionValue = previewParams.get("action");
const previewSceneMode: SceneMode = previewParams.get("scene") === "compact" ? "compact" : "full";
const visualPreviewMode: Mode = ["booting", "ready", "voice-starting", "listening", "working", "speaking", "degraded", "stopped"].includes(previewModeValue ?? "")
  ? previewModeValue as Mode
  : "ready";
if (!currentWindow) {
  state.sceneMode = previewSceneMode;
  document.documentElement.classList.add("visual-preview");
  if (previewParams.get("grid") === "1") document.documentElement.classList.add("transparency-grid");
}
if (currentWindow) {
  void currentWindow.onCloseRequested(async (event) => {
    event.preventDefault();
    await currentWindow.hide();
  });
}

document.querySelector<HTMLDivElement>("#app")!.innerHTML = `
<main class="shell" data-mode="booting" data-scene="${state.sceneMode}" data-subtitle-palette="${subtitlePalette}">
  <canvas id="particle-field" width="1440" height="900" aria-hidden="true"></canvas>
  <div id="window-drag-handle" class="window-drag-handle" aria-hidden="true"><i></i></div>
  <header class="topbar">
    <button id="settings" class="icon-button" data-i18n-aria-label="settings" data-i18n-title="settings" aria-label="${t("settings")}" title="${t("settings")}">⌘</button>
    <div class="window-controls">
      <button id="win-quit" class="icon-button danger" data-i18n-aria-label="quitJarvis" data-i18n-title="quitJarvis" aria-label="${t("quitJarvis")}" title="${t("quitJarvis")}">✕</button>
      <button id="win-minimize" class="icon-button" data-i18n-aria-label="minimize" data-i18n-title="minimize" aria-label="${t("minimize")}" title="${t("minimize")}">–</button>
      <button id="win-hide" class="icon-button" data-i18n-aria-label="hideWindow" data-i18n-title="hideWindow" aria-label="${t("hideWindow")}" title="${t("hideWindow")}">▾</button>
    </div>
  </header>
  <button id="scene-toggle" class="icon-button scene-toggle" data-i18n-aria-label="compactScene" data-i18n-title="compactScene" aria-label="${t("compactScene")}" title="${t("compactScene")}"><svg viewBox="0 0 24 24" aria-hidden="true"><path class="scene-icon scene-icon-compact" d="M4 9h5V4M20 9h-5V4M4 15h5v5M20 15h-5v5"></path><path class="scene-icon scene-icon-restore" d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"></path></svg></button>
  <section class="stage">
    <div class="avatar-window">
      <div class="character-aura"></div>
      <div class="character-rig">
        <div class="assembly-orbits" aria-hidden="true"><i></i><i></i><i></i></div>
        <div class="armor-shards" aria-hidden="true"></div>
        <img id="jarvis-character" class="helmet-character" src="/assets/jarvis-character-v2.png" data-i18n-alt="characterAlt" alt="${t("characterAlt")}" draggable="false">
        <div class="eye-system" aria-hidden="true"><i class="jarvis-eye eye-left"></i><i class="jarvis-eye eye-right"></i></div>
        <span class="jaw-cavity" aria-hidden="true"></span>
        <img id="jarvis-jaw" class="helmet-jaw" src="/assets/jarvis-character-v2.png" alt="" aria-hidden="true" draggable="false">
        <div class="helmet-scan"></div>
        <div class="assembly-flash" aria-hidden="true"></div>
      </div>
    </div>
    <button id="history-trigger" class="history-trigger" aria-label="${t("historyOpen")}" aria-controls="history-hud" aria-expanded="false">
      <span class="lyrics" id="lyrics" aria-live="polite"></span>
      <span class="history-trigger-hint" data-i18n="historyHint">${t("historyHint")}</span>
      <b id="history-unseen" hidden>0</b>
    </button>
  </section>
  <div class="sr-only" aria-live="polite" aria-atomic="true">
    <p id="user-transcript">${t("helloJarvis")}</p>
    <p id="assistant-transcript">${t("connectingThread")}</p>
  </div>
  <div id="history-backdrop" class="history-backdrop" aria-hidden="true"></div>
  <aside id="history-hud" class="history-hud" role="dialog" aria-modal="true" aria-labelledby="history-title" aria-hidden="true" inert>
    <div class="history-hud-grid" aria-hidden="true"></div>
    <header class="history-header" data-window-drag-surface>
      <div><span data-i18n="historyKicker">${t("historyKicker")}</span><h2 id="history-title" data-i18n="historyTitle">${t("historyTitle")}</h2></div>
      <i><span></span><b data-i18n="historyLive">${t("historyLive")}</b></i>
      <button id="history-close" data-i18n-aria-label="historyClose" data-i18n-title="historyClose" aria-label="${t("historyClose")}" title="${t("historyClose")}">×</button>
    </header>
    <div id="history-scroll" class="history-scroll" role="log" aria-live="polite" aria-relevant="additions text" tabindex="0">
      <div id="history-list" class="history-list"></div>
      <p id="history-empty" class="history-empty"><span data-i18n="historyEmpty">${t("historyEmpty")}</span><br><small data-i18n="historyEmptyDetail">${t("historyEmptyDetail")}</small></p>
    </div>
    <button id="history-jump" class="history-jump" hidden><span id="history-jump-copy">${t("historyLatest")}</span><b>↓</b></button>
    <footer class="history-footer"><span id="history-follow-state">${t("historyFollow")}</span><i></i><span data-i18n="historyReview">${t("historyReview")}</span></footer>
  </aside>
  <footer class="controls">
    <button id="mic" class="control mic" data-i18n-aria-label="voiceControl" aria-label="${t("voiceControl")}"><span aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="8.25" y="3" width="7.5" height="11.5" rx="3.75"></rect><path d="M5.5 11.25v.75a6.5 6.5 0 0 0 13 0v-.75M12 18.5V22M8.75 22h6.5"></path></svg></span><b data-i18n="voiceControl">${t("voiceControl")}</b><small data-i18n="voiceControlDetail">${t("voiceControlDetail")}</small></button>
    <form id="command-form" class="command"><input id="command-input" data-i18n-aria-label="commandLabel" data-i18n-placeholder="commandPlaceholder" aria-label="${t("commandLabel")}" placeholder="${t("commandPlaceholder")}" autocomplete="off"><button data-i18n="execute">${t("execute")}</button></form>
    <button id="stop" class="control stop" data-i18n-aria-label="stop" aria-label="${t("stop")}"><span aria-hidden="true"><svg viewBox="0 0 24 24"><rect class="stop-mark" x="6.5" y="6.5" width="11" height="11" rx="1.8"></rect></svg></span><b data-i18n="stop">${t("stop")}</b><small data-i18n="stopDetail">${t("stopDetail")}</small></button>
  </footer>
  <div id="degraded-banner" class="degraded-banner" hidden><b data-i18n="permissionBannerTitle">${t("permissionBannerTitle")}</b><span id="degraded-copy">${t("microphoneFirstUse")}</span></div>
  <dialog id="approval"><h2 data-i18n="approvalTitle">${t("approvalTitle")}</h2><p id="approval-copy">${t("approvalDescription")}</p><div><button id="deny" data-i18n="deny">${t("deny")}</button><button id="approve" data-i18n="allowOnce">${t("allowOnce")}</button></div></dialog>
  <dialog id="settings-dialog" class="settings-dialog" tabindex="-1">
    <header class="settings-header" data-window-drag-surface>
      <div><span data-i18n="settingsKicker">${t("settingsKicker")}</span><h2 data-i18n="settingsTitle">${t("settingsTitle")}</h2></div>
      <small data-i18n="wakePhrase">${t("wakePhrase")}</small>
    </header>
    <div id="settings-body" class="settings-body">
      <dl class="settings-status">
        <div><dt data-i18n="wakeListener">${t("wakeListener")}</dt><dd id="wake-auth">${t("checking")}</dd></div>
        <div><dt data-i18n="voiceCore">${t("voiceCore")}</dt><dd id="voice-auth">${t("checking")}</dd></div>
        <div><dt data-i18n="permissionMode">${t("permissionMode")}</dt><dd id="permission-mode-label">—</dd></div>
        <div><dt data-i18n="currentThread">${t("currentThread")}</dt><dd id="thread-id">—</dd></div>
      </dl>
      <section class="settings-section language-setting">
        <header><b data-i18n="languageTitle">${t("languageTitle")}</b><span data-i18n="languageInstant">${t("languageInstant")}</span></header>
        <div class="language-switch" role="group" aria-label="${t("languageGroup")}">
          <button type="button" data-language="zh" aria-pressed="${appLanguage === "zh"}">中文</button>
          <button type="button" data-language="en" aria-pressed="${appLanguage === "en"}">English</button>
        </div>
      </section>
      <section class="settings-section voice-setting">
        <header><b data-i18n="voiceSelectionTitle">${t("voiceSelectionTitle")}</b><span data-i18n="voiceSelectionNextSession">${t("voiceSelectionNextSession")}</span></header>
        <select id="voice-setting" data-i18n-aria-label="voiceSelectionLabel" aria-label="${t("voiceSelectionLabel")}"><option value="cove">Cove</option></select>
      </section>
      <section class="settings-section subtitle-setting">
        <header><b data-i18n="subtitlePaletteTitle">${t("subtitlePaletteTitle")}</b><span data-i18n="subtitlePaletteInstant">${t("subtitlePaletteInstant")}</span></header>
        <div class="subtitle-palettes" role="group" aria-label="${t("subtitlePaletteGroup")}">
          <button type="button" data-subtitle-palette="dual" aria-pressed="${subtitlePalette === "dual"}"><i aria-hidden="true"></i><span data-i18n="subtitlePaletteDual">${t("subtitlePaletteDual")}</span></button>
          <button type="button" data-subtitle-palette="ice" aria-pressed="${subtitlePalette === "ice"}"><i aria-hidden="true"></i><span data-i18n="subtitlePaletteIce">${t("subtitlePaletteIce")}</span></button>
          <button type="button" data-subtitle-palette="amber" aria-pressed="${subtitlePalette === "amber"}"><i aria-hidden="true"></i><span data-i18n="subtitlePaletteAmber">${t("subtitlePaletteAmber")}</span></button>
          <button type="button" data-subtitle-palette="mint" aria-pressed="${subtitlePalette === "mint"}"><i aria-hidden="true"></i><span data-i18n="subtitlePaletteMint">${t("subtitlePaletteMint")}</span></button>
        </div>
      </section>
      <section class="settings-section">
        <header><b data-i18n="workspaceTitle">${t("workspaceTitle")}</b><span data-i18n="restartRequired">${t("restartRequired")}</span></header>
        <label class="workspace-setting"><span class="sr-only" data-i18n="workspace">${t("workspace")}</span><input id="workspace-setting" autocomplete="off" spellcheck="false"></label>
      </section>
      <fieldset class="permission-setting">
        <legend data-i18n="operationsPermission">${t("operationsPermission")}</legend>
        <label><input type="radio" name="permission-mode" value="safe"><span><b data-i18n="permissionSafeTitle">${t("permissionSafeTitle")}</b><small data-i18n="permissionSafeDescription">${t("permissionSafeDescription")}</small></span></label>
        <label class="recommended"><input type="radio" name="permission-mode" value="auto"><span><b data-i18n="permissionAutoTitle">${t("permissionAutoTitle")}</b><small data-i18n="permissionAutoDescription">${t("permissionAutoDescription")}</small></span><em data-i18n="recommended">${t("recommended")}</em></label>
        <label class="danger"><input type="radio" name="permission-mode" value="full"><span><b data-i18n="permissionFullTitle">${t("permissionFullTitle")}</b><small data-i18n="permissionFullDescription">${t("permissionFullDescription")}</small></span></label>
      </fieldset>
      <label class="autostart-setting"><input type="checkbox" id="autostart-setting"><span><b data-i18n="autostartTitle">${t("autostartTitle")}</b><small data-i18n="autostartDescription">${t("autostartDescription")}</small></span></label>
      <p class="settings-note" data-i18n="settingsNote">${t("settingsNote")}</p>
    </div>
    <footer class="settings-actions"><button id="new-thread" class="new-thread" data-i18n="newThread">${t("newThread")}</button><span></span><button id="close-settings" data-i18n="cancel">${t("cancel")}</button><button id="save-settings" class="primary" data-i18n="saveSettings">${t("saveSettings")}</button></footer>
  </dialog>
</main>`;

const $ = <T extends Element>(selector: string) => document.querySelector<T>(selector)!;
const shell = $<HTMLElement>(".shell");
const transcript = $("#user-transcript");
const response = $("#assistant-transcript");
const banner = $("#degraded-banner") as HTMLDivElement;
const mic = $("#mic") as HTMLButtonElement;
const approval = $("#approval") as HTMLDialogElement;
const settings = $("#settings-dialog") as HTMLDialogElement;
const avatarWindow = $<HTMLElement>(".avatar-window");
const characterRig = $<HTMLElement>(".character-rig");
const hoverControls = $<HTMLElement>(".controls");
const settingsButton = $<HTMLButtonElement>("#settings");
const sceneToggleButton = $<HTMLButtonElement>("#scene-toggle");
const windowControls = $<HTMLElement>(".window-controls");
const lyricsElement = $<HTMLElement>("#lyrics");
const historyTrigger = $<HTMLButtonElement>("#history-trigger");
const historyBackdrop = $<HTMLDivElement>("#history-backdrop");
const historyHud = $<HTMLElement>("#history-hud");
const historyClose = $<HTMLButtonElement>("#history-close");
const historyScroll = $<HTMLElement>("#history-scroll");
const historyList = $<HTMLElement>("#history-list");
const historyEmpty = $<HTMLElement>("#history-empty");
const historyUnseen = $<HTMLElement>("#history-unseen");
const historyJump = $<HTMLButtonElement>("#history-jump");
const historyJumpCopy = $<HTMLElement>("#history-jump-copy");
const historyFollowState = $<HTMLElement>("#history-follow-state");
let controlsHideTimer: number | undefined;
let sceneTransitionTimer: number | undefined;
let characterActionTimer: number | undefined;
let quitArmed = false;
let quitArmTimer: number | undefined;
type TranslationValues = Record<string, string | number>;
type LocalizedValues = TranslationValues | (() => TranslationValues);
const localizedRuntimeCopy = new Map<Element, { key: TranslationKey; values?: LocalizedValues }>();

function resolveLocalizedValues(values?: LocalizedValues) {
  return typeof values === "function" ? values() : values;
}

function setLocalizedText(element: Element, key: TranslationKey, values?: LocalizedValues) {
  localizedRuntimeCopy.set(element, { key, values });
  element.textContent = t(key, resolveLocalizedValues(values));
}

function setPlainText(element: Element, text: string) {
  localizedRuntimeCopy.delete(element);
  element.textContent = text;
}

function refreshLocalizedRuntimeCopy() {
  for (const [element, copy] of localizedRuntimeCopy) {
    element.textContent = t(copy.key, resolveLocalizedValues(copy.values));
  }
  if (!currentWindow) {
    workspace = t("previewWorkspace");
    ($("#workspace-setting") as HTMLInputElement).value = workspace;
  }
}

async function applyLanguage(language: AppLanguage, persist = true) {
  appLanguage = language;
  document.documentElement.lang = language === "zh" ? "zh-CN" : "en";
  if (persist) localStorage.setItem(LANGUAGE_KEY, language);

  for (const element of document.querySelectorAll<HTMLElement>("[data-i18n]")) {
    element.textContent = t(element.dataset.i18n as TranslationKey);
  }
  for (const element of document.querySelectorAll<HTMLElement>("[data-i18n-title]")) {
    element.title = t(element.dataset.i18nTitle as TranslationKey);
  }
  for (const element of document.querySelectorAll<HTMLElement>("[data-i18n-aria-label]")) {
    element.setAttribute("aria-label", t(element.dataset.i18nAriaLabel as TranslationKey));
  }
  for (const element of document.querySelectorAll<HTMLInputElement>("[data-i18n-placeholder]")) {
    element.placeholder = t(element.dataset.i18nPlaceholder as TranslationKey);
  }
  for (const element of document.querySelectorAll<HTMLImageElement>("[data-i18n-alt]")) {
    element.alt = t(element.dataset.i18nAlt as TranslationKey);
  }
  for (const button of document.querySelectorAll<HTMLButtonElement>(".language-switch button")) {
    button.setAttribute("aria-pressed", String(button.dataset.language === language));
  }
  for (const entry of historyList.querySelectorAll<HTMLElement>(".history-entry")) {
    const role = entry.dataset.role as LyricRole;
    const label = entry.querySelector<HTMLElement>("header b");
    if (label && historyRoleLabelKeys[role]) label.textContent = t(historyRoleLabelKeys[role]);
  }
  for (const line of lyricsElement.querySelectorAll<HTMLElement>(".lyric-line")) {
    const role = line.dataset.role as LyricRole;
    const label = line.querySelector<HTMLElement>(".lyric-role");
    if (label && historyRoleLabelKeys[role]) label.textContent = t(historyRoleLabelKeys[role]);
  }
  refreshLocalizedRuntimeCopy();
  $(".language-switch").setAttribute("aria-label", t("languageGroup"));
  $(".subtitle-palettes").setAttribute("aria-label", t("subtitlePaletteGroup"));
  setMode(state.mode);
  syncPermissionControls();
  updateHistoryIndicators();
  if (state.directVoice) updateVoiceInfo(state.directVoice);
  if (state.wake) updateWakeStatus(state.wake);
  if (currentWindow) {
    try { await invoke("set_app_language", { language }); }
    catch { /* Keep renderer localization available if the tray is unavailable. */ }
  }
}

for (const button of document.querySelectorAll<HTMLButtonElement>(".language-switch button")) {
  button.addEventListener("click", () => void applyLanguage(button.dataset.language as AppLanguage));
}

function applySubtitlePalette(palette: SubtitlePalette) {
  subtitlePalette = palette;
  shell.dataset.subtitlePalette = palette;
  localStorage.setItem(SUBTITLE_PALETTE_KEY, palette);
  for (const button of document.querySelectorAll<HTMLButtonElement>(".subtitle-palettes button")) {
    button.setAttribute("aria-pressed", String(button.dataset.subtitlePalette === palette));
  }
}

for (const button of document.querySelectorAll<HTMLButtonElement>(".subtitle-palettes button")) {
  button.addEventListener("click", () => applySubtitlePalette(button.dataset.subtitlePalette as SubtitlePalette));
}

function revealControls() {
  if (controlsHideTimer !== undefined) window.clearTimeout(controlsHideTimer);
  shell.classList.add("controls-visible");
}

function scheduleControlsHide() {
  if (controlsHideTimer !== undefined) window.clearTimeout(controlsHideTimer);
  controlsHideTimer = window.setTimeout(() => {
    // The quit confirm must stay clickable for its full arming window.
    if (quitArmed) return;
    shell.classList.remove("controls-visible");
  }, 1500);
}

// The floating lyrics are the glanceable surface. The history HUD mirrors the
// same stream without discarding older entries, including live deltas.
type LyricRole = "user" | "jarvis" | "system";
const LYRIC_MAX_LINES = 3;
const HISTORY_MAX_ENTRIES = 160;
const transcriptDeduper = new TranscriptDeduper();
// Realtime user and assistant transcripts can interleave, so each role keeps
// its own live line; otherwise one utterance splits into duplicate entries.
let liveLyrics: Partial<Record<LyricRole, HTMLElement>> = {};
let liveHistoryEntries: Partial<Record<LyricRole, HTMLElement>> = {};
let agentHistoryUsesRealtime = false;
let historyPinnedToBottom = true;
let unseenHistoryEntries = 0;
let finalizedLyricByRole: Partial<Record<LyricRole, string>> = {};
let finalizedHistoryByRole: Partial<Record<LyricRole, string>> = {};

const historyRoleLabelKeys: Record<LyricRole, TranslationKey> = {
  user: "roleUser",
  jarvis: "roleJarvis",
  system: "roleSystem",
};

function mirrorAgentTranscriptToHistory() {
  return shouldMirrorTranscriptToHistory("agent", agentHistoryUsesRealtime);
}

function historyIsOpen() {
  return shell.classList.contains("history-open");
}

function historyAtBottom() {
  return historyScroll.scrollHeight - historyScroll.scrollTop - historyScroll.clientHeight < 36;
}

function updateHistoryIndicators() {
  const hasUnseen = unseenHistoryEntries > 0;
  const count = unseenHistoryEntries > 99 ? "99+" : String(unseenHistoryEntries);
  historyUnseen.hidden = !hasUnseen;
  historyUnseen.textContent = count;
  historyTrigger.dataset.unseen = hasUnseen ? count : "";
  historyTrigger.setAttribute(
    "aria-label",
    hasUnseen ? t("historyOpenUnread", { count }) : t("historyOpen"),
  );
  historyJump.hidden = !hasUnseen || !historyIsOpen();
  historyJumpCopy.textContent = hasUnseen ? t("historyUnread", { count }) : t("historyLatest");
  historyFollowState.textContent = historyPinnedToBottom ? t("historyFollow") : t("historyHeld");
}

function scrollToHistoryEnd(behavior: ScrollBehavior = "auto", force = false) {
  if (!force && (!historyPinnedToBottom || !historyIsOpen())) return;
  requestAnimationFrame(() => {
    historyScroll.scrollTo({ top: historyScroll.scrollHeight, behavior });
  });
}

function settleLiveHistory(role?: LyricRole) {
  const roles = role ? [role] : Object.keys(liveHistoryEntries) as LyricRole[];
  for (const liveRole of roles) {
    const entry = liveHistoryEntries[liveRole];
    if (entry) delete entry.dataset.live;
    delete liveHistoryEntries[liveRole];
  }
}

function appendHistoryEntry(role: LyricRole, text: string, live = false, source: TranscriptSource = "system") {
  const trimmed = text.trim();
  if (!trimmed) return;
  settleLiveHistory(role);
  historyEmpty.hidden = true;
  const entry = document.createElement("article");
  entry.className = "history-entry";
  entry.dataset.role = role;
  entry.dataset.source = source;
  if (live) entry.dataset.live = "true";

  const meta = document.createElement("header");
  const label = document.createElement("b");
  label.textContent = t(historyRoleLabelKeys[role]);
  const timestamp = document.createElement("time");
  timestamp.dateTime = new Date().toISOString();
  timestamp.textContent = new Date().toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  meta.append(label, timestamp);

  const body = document.createElement("p");
  body.textContent = trimmed;
  entry.append(meta, body);
  historyList.append(entry);
  while (historyList.childElementCount > HISTORY_MAX_ENTRIES) {
    historyList.firstElementChild?.remove();
  }
  for (const liveRole of Object.keys(liveHistoryEntries) as LyricRole[]) {
    if (!liveHistoryEntries[liveRole]?.isConnected) delete liveHistoryEntries[liveRole];
  }
  if (live) liveHistoryEntries[role] = entry;

  if (historyIsOpen() && historyPinnedToBottom) {
    scrollToHistoryEnd("smooth");
  } else {
    entry.dataset.unseen = "true";
    unseenHistoryEntries += 1;
    updateHistoryIndicators();
  }
}

function updateLiveHistory(role: LyricRole, text: string, source: TranscriptSource) {
  const trimmed = text.trim();
  if (!trimmed) return;
  delete finalizedHistoryByRole[role];
  const liveEntry = liveHistoryEntries[role];
  if (!liveEntry) {
    appendHistoryEntry(role, trimmed, true, source);
    return;
  }
  const body = liveEntry.querySelector("p");
  if (body) body.textContent = trimmed;
  scrollToHistoryEnd();
}

function finalizeLiveHistory(role: LyricRole, text: string) {
  const trimmed = text.trim();
  const liveEntry = liveHistoryEntries[role];
  if (liveEntry) {
    const body = liveEntry.querySelector("p");
    if (trimmed && body) body.textContent = trimmed;
    settleLiveHistory(role);
    scrollToHistoryEnd();
  } else if (trimmed && finalizedHistoryByRole[role] !== trimmed) {
    appendHistoryEntry(role, trimmed);
  }
  if (trimmed) finalizedHistoryByRole[role] = trimmed;
}

function clearConversationHistory() {
  liveLyrics = {};
  liveHistoryEntries = {};
  agentHistoryUsesRealtime = false;
  historyPinnedToBottom = true;
  unseenHistoryEntries = 0;
  finalizedLyricByRole = {};
  finalizedHistoryByRole = {};
  transcriptDeduper.clear();
  lyricsElement.replaceChildren();
  historyList.replaceChildren();
  historyEmpty.hidden = false;
  updateHistoryIndicators();
}

function setHistoryOpen(open: boolean, focus = true) {
  shell.classList.toggle("history-open", open);
  historyTrigger.setAttribute("aria-expanded", String(open));
  historyHud.setAttribute("aria-hidden", String(!open));
  historyHud.inert = !open;
  if (open) {
    historyPinnedToBottom = true;
    unseenHistoryEntries = 0;
    updateHistoryIndicators();
    scrollToHistoryEnd("smooth", true);
    if (focus) historyScroll.focus({ preventScroll: true });
  }
}

function historyFocusableElements() {
  return [historyClose, historyScroll, historyJump].filter((element) => !element.hidden);
}

function settleLiveLyric(role?: LyricRole) {
  const roles = role ? [role] : Object.keys(liveLyrics) as LyricRole[];
  for (const liveRole of roles) {
    liveLyrics[liveRole]?.classList.remove("live");
    delete liveLyrics[liveRole];
  }
}

function syncLyricAges() {
  const lines = Array.from(lyricsElement.children) as HTMLElement[];
  while (lines.length > LYRIC_MAX_LINES) lines.shift()?.remove();
  for (const role of Object.keys(liveLyrics) as LyricRole[]) {
    if (!liveLyrics[role]?.isConnected) delete liveLyrics[role];
  }
  const visibleLines = Array.from(lyricsElement.children) as HTMLElement[];
  const newestIndex = visibleLines.length - 1;
  for (const [index, line] of visibleLines.entries()) {
    line.dataset.age = String(newestIndex - index);
  }
}

function createLyricLine(role: LyricRole, text: string, live = false, source: TranscriptSource = "system") {
  const line = document.createElement("span");
  line.className = "lyric-line";
  line.dataset.role = role;
  line.dataset.source = source;
  line.dataset.age = "0";
  if (live) line.classList.add("live");

  const label = document.createElement("b");
  label.className = "lyric-role";
  label.textContent = t(historyRoleLabelKeys[role]);
  const copy = document.createElement("span");
  copy.className = "lyric-copy";
  copy.textContent = text;
  line.append(label, copy);
  return line;
}

function setLyricText(line: HTMLElement, text: string) {
  const copy = line.querySelector<HTMLElement>(".lyric-copy");
  if (copy) copy.textContent = text;
}

function pushLyric(role: LyricRole, text: string, live = false, source: TranscriptSource = "system") {
  const trimmed = text.trim();
  if (!trimmed) return;
  if (!live && !transcriptDeduper.accept(role, trimmed, source)) return;
  delete finalizedLyricByRole[role];
  delete finalizedHistoryByRole[role];
  settleLiveLyric(role);
  const line = createLyricLine(role, trimmed, live, source);
  lyricsElement.append(line);
  if (live) liveLyrics[role] = line;
  syncLyricAges();
  appendHistoryEntry(role, trimmed, live, source);
}

function updateLiveLyric(
  role: LyricRole,
  text: string,
  source: TranscriptSource,
  mirrorHistory = true,
) {
  const trimmed = text.trim();
  if (!trimmed) return;
  delete finalizedLyricByRole[role];
  const liveLine = liveLyrics[role];
  if (liveLine) setLyricText(liveLine, trimmed);
  else {
    const line = createLyricLine(role, trimmed, true, source);
    lyricsElement.append(line);
    liveLyrics[role] = line;
  }
  syncLyricAges();
  if (mirrorHistory) updateLiveHistory(role, trimmed, source);
}

function discardDuplicateLiveLyric(role: LyricRole) {
  liveLyrics[role]?.remove();
  delete liveLyrics[role];
  syncLyricAges();
}

function discardDuplicateLiveTranscript(role: LyricRole, text: string, source: TranscriptSource) {
  discardDuplicateLiveLyric(role);

  const historyEntries = Array.from(
    historyList.querySelectorAll<HTMLElement>(".history-entry"),
  );
  const duplicateHistoryIndex = findTranscriptEntryToDiscard(
    historyEntries.map((entry) => ({
      role: entry.dataset.role as LyricRole,
      text: entry === liveHistoryEntries[role]
        ? text
        : entry.querySelector("p")?.textContent ?? "",
      source: entry.dataset.source as TranscriptSource,
    })),
    role,
    text,
    source,
  );
  const duplicateHistoryEntry = historyEntries[duplicateHistoryIndex];
  if (duplicateHistoryEntry) {
    if (duplicateHistoryEntry.dataset.unseen === "true" && unseenHistoryEntries > 0) {
      unseenHistoryEntries -= 1;
      updateHistoryIndicators();
    }
    duplicateHistoryEntry.remove();
    if (liveHistoryEntries[role] === duplicateHistoryEntry) delete liveHistoryEntries[role];
  }
  historyEmpty.hidden = historyList.childElementCount > 0;
  scrollToHistoryEnd();
}

function finalizeLiveLyric(
  role: LyricRole,
  text: string,
  source: TranscriptSource,
  mirrorHistory = true,
) {
  const trimmed = text.trim();
  if (trimmed && !transcriptDeduper.accept(role, trimmed, source)) {
    if (mirrorHistory) discardDuplicateLiveTranscript(role, trimmed, source);
    else discardDuplicateLiveLyric(role);
    return;
  }
  const liveLine = liveLyrics[role];
  if (liveLine) {
    if (trimmed) setLyricText(liveLine, trimmed);
    settleLiveLyric(role);
  } else if (trimmed && finalizedLyricByRole[role] !== trimmed) {
    lyricsElement.append(createLyricLine(role, trimmed));
  }
  if (trimmed) finalizedLyricByRole[role] = trimmed;
  syncLyricAges();
  if (mirrorHistory) finalizeLiveHistory(role, trimmed);
}

function dropLiveCaret() {
  settleLiveLyric();
  settleLiveHistory();
}

function finalizeAgentLyric(text: string) {
  const trimmed = text.trim();
  if (!trimmed || trimmed === finalizedAgentMessage) return;
  finalizedAgentMessage = trimmed;
  finalizeLiveLyric("jarvis", trimmed, "agent", mirrorAgentTranscriptToHistory());
}

historyTrigger.addEventListener("click", () => setHistoryOpen(true));
historyClose.addEventListener("click", () => {
  setHistoryOpen(false, false);
  historyTrigger.focus();
});
historyBackdrop.addEventListener("click", () => {
  setHistoryOpen(false, false);
  historyTrigger.focus();
});
historyJump.addEventListener("click", () => {
  historyPinnedToBottom = true;
  unseenHistoryEntries = 0;
  updateHistoryIndicators();
  scrollToHistoryEnd("smooth", true);
});
historyScroll.addEventListener("scroll", () => {
  historyPinnedToBottom = historyAtBottom();
  if (historyPinnedToBottom && unseenHistoryEntries > 0) unseenHistoryEntries = 0;
  updateHistoryIndicators();
}, { passive: true });
document.addEventListener("keydown", (event) => {
  if (event.key === "Tab" && historyIsOpen()) {
    const focusable = historyFocusableElements();
    const first = focusable[0];
    const last = focusable.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  }
  if (event.key === "Escape" && historyIsOpen() && !settings.open && !approval.open) {
    setHistoryOpen(false, false);
    historyTrigger.focus();
  }
});

type CharacterAction = "acknowledge" | "approval" | "complete" | "error";

function triggerCharacterAction(action: CharacterAction, duration = 1100) {
  if (characterActionTimer !== undefined) window.clearTimeout(characterActionTimer);
  for (const name of ["acknowledge", "approval", "complete", "error"] as const) {
    shell.classList.remove(`action-${name}`);
  }
  void shell.clientWidth;
  shell.classList.add(`action-${action}`);
  characterActionTimer = window.setTimeout(() => shell.classList.remove(`action-${action}`), duration);
}

for (const area of [characterRig, hoverControls, settingsButton, sceneToggleButton, windowControls]) {
  area.addEventListener("pointerenter", revealControls);
  area.addEventListener("pointerleave", scheduleControlsHide);
}
shell.addEventListener("focusin", (event) => {
  if (event.target instanceof Element && (hoverControls.contains(event.target) || settingsButton.contains(event.target) || sceneToggleButton.contains(event.target))) revealControls();
});
shell.addEventListener("focusout", scheduleControlsHide);

type ApprovalRequest = { id: number | string; method: string; params?: any };
const approvalQueue: ApprovalRequest[] = [];
function clipDetail(value: unknown, limit = 240) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}
function describeApproval({ method, params = {} }: ApprovalRequest) {
  if (method === "item/commandExecution/requestApproval" || method === "execCommandApproval") {
    const command = Array.isArray(params.command) ? params.command.join(" ") : params.command;
    return t("approvalCommand", { detail: clipDetail(command || params.reason || method) });
  }
  if (method === "item/fileChange/requestApproval" || method === "applyPatchApproval") {
    const files = Object.keys(params.fileChanges ?? {}).join(", ");
    return t("approvalFileChange", { detail: clipDetail(params.reason || files || params.grantRoot || method) });
  }
  if (method === "item/permissions/requestApproval") {
    return t("approvalPermissions", { detail: clipDetail(params.reason || JSON.stringify(params.permissions ?? {})) });
  }
  if (method === "mcpServer/elicitation/request") {
    return t("approvalMcp", { server: params.serverName || "MCP", detail: clipDetail(params.message || params.url) });
  }
  return t("approvalRequest", { method });
}
function presentNextApproval() {
  if (approval.open || approvalQueue.length === 0) return;
  $("#approval-copy").textContent = describeApproval(approvalQueue[0]);
  approval.showModal();
}
// One glanceable line per tool step so the user can see what Codex is doing.
function describeToolActivity(item: any) {
  switch (item?.type) {
    case "commandExecution":
      return t("activityCommand", { detail: clipDetail(item.command, 80) });
    case "mcpToolCall": {
      if (item.server === "cua_repl") {
        const code = typeof item.arguments?.code === "string" ? item.arguments.code : "";
        const app = /getApp\(\s*["'`]([^"'`]+)/.exec(code)?.[1];
        return t("activityComputerUse", { detail: app ?? `${item.server}.${item.tool}` });
      }
      return t("activityTool", { detail: `${item.server}.${item.tool}` });
    }
    case "dynamicToolCall":
      return t("activityTool", { detail: [item.namespace, item.tool].filter(Boolean).join(".") });
    case "fileChange":
      return t("activityFileChange", {
        detail: clipDetail((item.changes ?? []).map((change: any) => change?.path).filter(Boolean).join(", "), 80),
      });
    case "webSearch":
      return item.query ? t("activityWebSearch", { detail: clipDetail(item.query, 80) }) : "";
    case "collabAgentToolCall":
      return t("activityAgent", { detail: clipDetail(item.prompt || item.tool, 80) });
    default:
      return "";
  }
}
function setMode(mode: Mode) {
  state.mode = mode; shell.setAttribute("data-mode", mode);
  if (mode === "voice-starting") {
    shell.classList.remove("is-forming");
    void shell.clientWidth;
    shell.classList.add("is-forming");
    startParticleFormation();
  }
}

async function settleSceneWindow() {
  if (!currentWindow) return state.sceneMode;
  try {
    return await invoke<SceneMode>("settle_scene_window");
  } catch (error) {
    setPlainText(response, String(error));
    return null;
  }
}

async function prepareSceneWindowResize() {
  if (!currentWindow) return state.sceneMode;
  try {
    return await invoke<SceneMode>("prepare_scene_window_resize");
  } catch (error) {
    setPlainText(response, String(error));
    return null;
  }
}

async function waitForSceneViewport(mode: SceneMode) {
  const target = SCENE_VIEWPORT_SIZE[mode];
  const viewportMatches = () =>
    Math.abs(window.innerWidth - target.width) <= 1
    && Math.abs(window.innerHeight - target.height) <= 1;

  if (!viewportMatches()) {
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(fallbackTimer);
        window.removeEventListener("resize", inspectViewport);
        resolve();
      };
      const inspectViewport = () => {
        if (viewportMatches()) finish();
      };
      const fallbackTimer = window.setTimeout(finish, SCENE_VIEWPORT_SETTLE_TIMEOUT_MS);
      window.addEventListener("resize", inspectViewport);
      inspectViewport();
    });
  }
}

function abortSceneResize() {
  shell.removeAttribute("data-scene-transition");
  sceneToggleButton.disabled = false;
}

async function resizeSceneWindow(nextMode: SceneMode, beforeReveal?: () => void) {
  const preparedMode = await prepareSceneWindowResize();
  if (preparedMode !== nextMode) {
    if (preparedMode) {
      try { await invoke("finish_scene_window_resize"); } catch { /* The original window is still visible. */ }
      setSceneMode(preparedMode);
    }
    abortSceneResize();
    return false;
  }
  const appliedMode = await settleSceneWindow();
  if (appliedMode !== nextMode) {
    try { await invoke("finish_scene_window_resize"); } catch { /* Preserve the snapshot if restoration failed. */ }
    if (appliedMode) setSceneMode(appliedMode);
    abortSceneResize();
    return false;
  }
  await waitForSceneViewport(nextMode);
  beforeReveal?.();
  // Resolve the target layout before asking the native side for a target-
  // viewport snapshot. That explicit snapshot is the render barrier; an
  // occluded WKWebView may suspend requestAnimationFrame indefinitely.
  void characterRig.clientWidth;
  try {
    await invoke("finish_scene_window_resize");
  } catch (error) {
    setPlainText(response, String(error));
    abortSceneResize();
    return false;
  }
  return true;
}

async function completeSceneTransition(nextMode: SceneMode) {
  if (nextMode === "compact") {
    if (!await resizeSceneWindow(nextMode)) return;
    if (shell.getAttribute("data-scene-transition") !== nextMode) return;
    prepareVisualParticlesForCurrentScene();
  }
  if (shell.getAttribute("data-scene-transition") !== nextMode) return;
  shell.removeAttribute("data-scene-transition");
  sceneToggleButton.disabled = false;
  if (nextMode === "compact") scheduleControlsHide();
}

async function applyBackendSceneMode(nextMode: SceneMode) {
  if (nextMode === state.sceneMode) return;
  if (state.sceneMode === "compact" && nextMode === "full") {
    shell.setAttribute("data-scene-transition", nextMode);
    sceneToggleButton.disabled = true;
    if (!await resizeSceneWindow(nextMode, () => setSceneMode(nextMode))) return;
    return;
  }
  setSceneMode(nextMode);
  if (nextMode === "compact" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    shell.setAttribute("data-scene-transition", nextMode);
    sceneToggleButton.disabled = true;
    if (await resizeSceneWindow(nextMode)) {
      prepareVisualParticlesForCurrentScene();
    }
    shell.removeAttribute("data-scene-transition");
    sceneToggleButton.disabled = false;
  }
}

function beginSceneTransition(nextMode: SceneMode) {
  if (nextMode === state.sceneMode) return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    if (sceneTransitionTimer !== undefined) window.clearTimeout(sceneTransitionTimer);
    sceneTransitionTimer = undefined;
    shell.removeAttribute("data-scene-transition");
    sceneToggleButton.disabled = false;
    return;
  }
  shell.setAttribute("data-scene-transition", nextMode);
  sceneToggleButton.disabled = true;
  if (sceneTransitionTimer !== undefined) window.clearTimeout(sceneTransitionTimer);
  sceneTransitionTimer = window.setTimeout(() => {
    sceneTransitionTimer = undefined;
    void completeSceneTransition(nextMode);
  }, SCENE_TRANSITION_MS);
}

function setSceneMode(mode: SceneMode) {
  const nextMode = mode === "compact" ? "compact" : "full";
  if (nextMode !== state.sceneMode) beginSceneTransition(nextMode);
  state.sceneMode = nextMode;
  shell.setAttribute("data-scene", state.sceneMode);
  const sceneLabelKey: TranslationKey = state.sceneMode === "compact" ? "restoreFullScene" : "compactScene";
  sceneToggleButton.setAttribute("data-i18n-aria-label", sceneLabelKey);
  sceneToggleButton.setAttribute("data-i18n-title", sceneLabelKey);
  sceneToggleButton.setAttribute("aria-label", t(sceneLabelKey));
  sceneToggleButton.title = t(sceneLabelKey);
  if (state.sceneMode === "compact") {
    if (historyIsOpen()) setHistoryOpen(false, false);
    if (settings.open) settings.close();
  }
}

setSceneMode(state.sceneMode);
sceneToggleButton.addEventListener("click", async () => {
  const previousSceneMode = state.sceneMode;
  const nextSceneMode: SceneMode = previousSceneMode === "compact" ? "full" : "compact";
  if (!currentWindow) {
    setSceneMode(nextSceneMode);
    return;
  }
  if (nextSceneMode === "compact") setSceneMode(nextSceneMode);
  try {
    const appliedSceneMode = await invoke<SceneMode>("toggle_compact_scene");
    if (appliedSceneMode !== nextSceneMode) void applyBackendSceneMode(appliedSceneMode);
  } catch (error) {
    setSceneMode(previousSceneMode);
    setPlainText(response, String(error));
  }
});

type VisualParticle = {
  fromX: number;
  fromY: number;
  targetX: number;
  targetY: number;
  size: number;
  phase: number;
  delay: number;
  curve: number;
  amber: boolean;
};

const particleCanvas = $("#particle-field") as HTMLCanvasElement;
const particleContext = particleCanvas.getContext("2d")!;
const characterImage = $("#jarvis-character") as HTMLImageElement;
const armorShardLayer = $<HTMLElement>(".armor-shards");
const armorShardSpecs = [
  ["polygon(35% 4%,65% 4%,63% 23%,37% 23%)", 0, -390, -8, 80],
  ["polygon(17% 9%,37% 4%,38% 31%,22% 35%)", -430, -280, -24, 0],
  ["polygon(63% 4%,83% 9%,78% 35%,62% 31%)", 430, -280, 24, 20],
  ["polygon(37% 22%,63% 22%,61% 45%,39% 45%)", 30, -320, 10, 170],
  ["polygon(20% 31%,39% 27%,43% 48%,19% 49%)", -470, -120, -32, 100],
  ["polygon(61% 27%,80% 31%,81% 49%,57% 48%)", 470, -120, 32, 120],
  ["polygon(16% 45%,43% 44%,46% 57%,20% 59%)", -520, -20, -18, 220],
  ["polygon(57% 44%,84% 45%,80% 59%,54% 57%)", 520, -20, 18, 240],
  ["polygon(42% 43%,58% 43%,59% 70%,41% 70%)", 0, 390, -10, 300],
  ["polygon(19% 56%,42% 54%,41% 73%,24% 78%)", -480, 180, -28, 280],
  ["polygon(58% 54%,81% 56%,76% 78%,59% 73%)", 480, 180, 28, 300],
  ["polygon(24% 73%,42% 68%,45% 84%,31% 88%)", -340, 330, 22, 390],
  ["polygon(58% 68%,76% 73%,69% 88%,55% 84%)", 340, 330, -22, 410],
  ["polygon(41% 68%,59% 68%,56% 88%,44% 88%)", 40, 430, 14, 470],
  ["polygon(31% 85%,45% 82%,44% 96%,36% 94%)", -250, 460, -30, 500],
  ["polygon(55% 82%,69% 85%,64% 94%,56% 96%)", 250, 460, 30, 520],
  ["polygon(43% 86%,57% 86%,56% 98%,44% 98%)", 0, 520, -12, 560],
  ["polygon(12% 25%,24% 19%,22% 45%,14% 52%)", -560, -210, -38, 180],
  ["polygon(76% 19%,88% 25%,86% 52%,78% 45%)", 560, -210, 38, 200],
] as const;

for (const [clip, translateX, translateY, rotation, delay] of armorShardSpecs) {
  const shard = document.createElement("i");
  shard.className = "armor-shard";
  shard.style.setProperty("--shard-clip", clip);
  shard.style.setProperty("--shard-x", `${translateX}px`);
  shard.style.setProperty("--shard-y", `${translateY}px`);
  shard.style.setProperty("--shard-rotation", `${rotation}deg`);
  shard.style.setProperty("--shard-delay", `${delay}ms`);
  if (Math.abs(rotation) >= 28 || delay % 3 === 0) shard.classList.add("amber-edge");
  armorShardLayer.append(shard);
}

let visualParticles: VisualParticle[] = [];
let formationStartedAt = -10_000;
let particleTargetBounds = { left: 0, top: 0, width: 1, height: 1 };
const FORMATION_DURATION = 3200;
const reducedMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");

function scatterParticleFromWindowEdge(particle: VisualParticle) {
  const edge = Math.floor(Math.random() * 4);
  const inset = Math.random() * 24;
  if (edge === 0) {
    particle.fromX = inset;
    particle.fromY = Math.random() * particleCanvas.height;
  } else if (edge === 1) {
    particle.fromX = particleCanvas.width - inset;
    particle.fromY = Math.random() * particleCanvas.height;
  } else {
    particle.fromX = Math.random() * particleCanvas.width;
    particle.fromY = edge === 2 ? inset : particleCanvas.height - inset;
  }
}

function syncParticleCanvasSize() {
  const bounds = shell.getBoundingClientRect();
  const width = Math.max(1, Math.round(bounds.width));
  const height = Math.max(1, Math.round(bounds.height));
  if (particleCanvas.width !== width) particleCanvas.width = width;
  if (particleCanvas.height !== height) particleCanvas.height = height;
}

function prepareVisualParticles() {
  if (!characterImage.naturalWidth || reducedMotionQuery.matches) {
    visualParticles = [];
    return;
  }
  syncParticleCanvasSize();
  const sample = document.createElement("canvas");
  sample.width = particleCanvas.width;
  sample.height = particleCanvas.height;
  const context = sample.getContext("2d", { willReadFrequently: true })!;
  const shellBounds = shell.getBoundingClientRect();
  const characterBounds = characterImage.getBoundingClientRect();
  const left = characterBounds.left - shellBounds.left;
  const top = characterBounds.top - shellBounds.top;
  particleTargetBounds = { left, top, width: characterBounds.width, height: characterBounds.height };
  context.drawImage(characterImage, left, top, characterBounds.width, characterBounds.height);
  const pixels = context.getImageData(0, 0, sample.width, sample.height).data;
  visualParticles = [];
  for (let y = 0; y < sample.height; y += 7) {
    for (let x = 0; x < sample.width; x += 7) {
      const alpha = pixels[(y * sample.width + x) * 4 + 3];
      if (alpha < 46 || Math.random() > .82) continue;
      const particle: VisualParticle = {
        fromX: 0,
        fromY: 0,
        targetX: x + (Math.random() - .5) * 5,
        targetY: y + (Math.random() - .5) * 5,
        size: Math.random() > .965 ? 2.6 + Math.random() * 1.8 : .45 + Math.random() * 1.65,
        phase: Math.random() * Math.PI * 2,
        delay: Math.random() * .3,
        curve: (Math.random() - .5) * (90 + Math.random() * 190),
        amber: Math.random() < .16,
      };
      scatterParticleFromWindowEdge(particle);
      visualParticles.push(particle);
    }
  }
}

function startParticleFormation() {
  if (reducedMotionQuery.matches) return;
  if (!visualParticles.length) prepareVisualParticles();
  formationStartedAt = performance.now();
  for (const particle of visualParticles) scatterParticleFromWindowEdge(particle);
}

function easeFormation(value: number) {
  const clamped = Math.max(0, Math.min(1, value));
  return clamped * clamped * (3 - 2 * clamped);
}

function particlePosition(particle: VisualParticle, progress: number) {
  const eased = easeFormation(progress);
  const deltaX = particle.targetX - particle.fromX;
  const deltaY = particle.targetY - particle.fromY;
  const distance = Math.max(1, Math.hypot(deltaX, deltaY));
  const bend = Math.sin(eased * Math.PI) * particle.curve;
  return {
    x: particle.fromX + deltaX * eased - deltaY / distance * bend,
    y: particle.fromY + deltaY * eased + deltaX / distance * bend,
  };
}

function drawFormationEnergy(now: number, rawProgress: number) {
  if (rawProgress < 0 || rawProgress > 1.12) return;
  const progress = Math.max(0, Math.min(1, rawProgress));
  const centerX = particleTargetBounds.left + particleTargetBounds.width / 2;
  const centerY = particleTargetBounds.top + particleTargetBounds.height / 2;
  const intensity = Math.sin(progress * Math.PI);
  const outerRadius = Math.max(particleCanvas.width, particleCanvas.height) * .56;
  const targetRadius = Math.max(particleTargetBounds.width, particleTargetBounds.height) * .48;
  const radius = outerRadius + (targetRadius - outerRadius) * easeFormation(progress);

  particleContext.save();
  particleContext.globalCompositeOperation = "lighter";
  particleContext.translate(centerX, centerY);
  particleContext.scale(1, .72);
  for (let index = 0; index < 4; index += 1) {
    const ringRadius = radius + index * 34;
    particleContext.beginPath();
    particleContext.setLineDash([16 + index * 5, 34 + index * 7]);
    particleContext.lineDashOffset = (index % 2 ? 1 : -1) * now / (12 + index * 3);
    particleContext.arc(0, 0, ringRadius, 0, Math.PI * 2);
    particleContext.lineWidth = index === 0 ? 1.8 : .75;
    particleContext.strokeStyle = index === 2
      ? `rgba(255,155,47,${intensity * .48})`
      : `rgba(34,199,255,${intensity * (.56 - index * .08)})`;
    particleContext.stroke();
  }
  particleContext.restore();

  const shock = Math.max(0, Math.min(1, (progress - .68) / .25));
  if (shock > 0 && shock < 1) {
    particleContext.save();
    particleContext.globalCompositeOperation = "lighter";
    particleContext.beginPath();
    particleContext.ellipse(
      centerX,
      centerY,
      targetRadius * (.65 + shock * 1.35),
      targetRadius * (.48 + shock * .95),
      0,
      0,
      Math.PI * 2,
    );
    particleContext.strokeStyle = `rgba(134,229,255,${(1 - shock) * .85})`;
    particleContext.shadowColor = "#22c7ff";
    particleContext.shadowBlur = 28;
    particleContext.lineWidth = 2.4;
    particleContext.stroke();
    particleContext.restore();
  }
}

function particleFieldCenter() {
  return {
    x: particleTargetBounds.left + particleTargetBounds.width / 2,
    y: particleTargetBounds.top + particleTargetBounds.height / 2,
    radius: Math.max(particleTargetBounds.width, particleTargetBounds.height) * .5,
  };
}

// Conversation-mode rings around the character: voice ripples while Jarvis
// speaks, a sonar ring while listening, sweeping arcs while Codex works.
function drawAmbientRings(now: number) {
  const { x, y, radius } = particleFieldCenter();
  const level = state.level;
  particleContext.save();
  particleContext.globalCompositeOperation = "lighter";
  if (state.mode === "speaking") {
    const strength = .25 + level * .75;
    for (let index = 0; index < 3; index += 1) {
      const progress = ((now / 1500) + index / 3) % 1;
      const ringRadius = radius * (1.02 + progress * (.52 + level * .4));
      particleContext.beginPath();
      particleContext.ellipse(x, y, ringRadius, ringRadius * .92, 0, 0, Math.PI * 2);
      particleContext.strokeStyle = `rgba(34,199,255,${(1 - progress) * .36 * strength})`;
      particleContext.lineWidth = 1.7 - progress;
      particleContext.stroke();
    }
  } else if (state.mode === "listening") {
    particleContext.beginPath();
    particleContext.setLineDash([10, 26]);
    particleContext.lineDashOffset = -now / 24;
    particleContext.ellipse(x, y, radius * 1.1, radius, 0, 0, Math.PI * 2);
    particleContext.strokeStyle = `rgba(34,199,255,${.16 + level * .32})`;
    particleContext.lineWidth = 1;
    particleContext.stroke();
    particleContext.setLineDash([]);
  } else if (state.mode === "working") {
    for (const [direction, offset, scale] of [[1, 0, 1.12], [-1, Math.PI, 1.26]] as const) {
      const start = direction * now / 900 + offset;
      particleContext.beginPath();
      particleContext.ellipse(x, y, radius * scale, radius * scale * .94, 0, start, start + Math.PI * .62);
      particleContext.strokeStyle = "rgba(255,155,47,.42)";
      particleContext.lineWidth = 1.4;
      particleContext.stroke();
    }
  }
  particleContext.restore();
}

function clearParticleField() {
  particleContext.clearRect(0, 0, particleCanvas.width, particleCanvas.height);
}

function drawParticleField(now: number) {
  if (shell.hasAttribute("data-scene-transition")) {
    requestAnimationFrame(drawParticleField);
    return;
  }
  clearParticleField();
  if (!historyIsOpen() && !reducedMotionQuery.matches && visualParticles.length) {
    const rawProgress = (now - formationStartedAt) / FORMATION_DURATION;
    const forming = rawProgress >= 0 && rawProgress < 1.08;
    const idleStrength = state.mode === "speaking" ? .2 + state.level * .55 : state.mode === "working" ? .12 : .07;
    const center = particleFieldCenter();
    particleContext.globalCompositeOperation = "lighter";
    for (const particle of visualParticles) {
      const localRaw = forming ? (rawProgress - particle.delay) / (1 - particle.delay) : 1;
      const progress = Math.max(0, Math.min(1, localRaw));
      const point = particlePosition(particle, progress);
      const previous = particlePosition(particle, Math.max(0, progress - (.035 + particle.size * .008)));
      const drift = forming ? 0 : Math.sin(now / 760 + particle.phase) * (1.1 + state.level * 3.2);
      let x = point.x + drift;
      let y = point.y + Math.cos(now / 830 + particle.phase) * (forming ? 0 : 1.4);
      if (!forming) {
        if (state.mode === "speaking") {
          const deltaX = x - center.x, deltaY = y - center.y;
          const distance = Math.max(1, Math.hypot(deltaX, deltaY));
          const push = state.level * 30 * (.6 + .4 * Math.sin(now / 300 + particle.phase));
          x += deltaX / distance * push;
          y += deltaY / distance * push;
        } else if (state.mode === "listening" || state.mode === "working") {
          const speed = state.mode === "working" ? .00022 : .00008;
          const angle = now * speed * (particle.amber ? 1.35 : 1) + particle.phase;
          const orbit = state.mode === "working" ? 9 : 5;
          x += Math.cos(angle) * orbit;
          y += Math.sin(angle) * orbit * .8;
        }
      }
      const alpha = forming
        ? localRaw < 0
          ? .12 + Math.sin(now / 180 + particle.phase) * .08
          : .34 + Math.sin(progress * Math.PI) * .66
        : idleStrength;
      const color = state.mode === "working"
        ? "255,155,47"
        : state.mode === "stopped"
          ? "255,73,62"
          : particle.amber
            ? "255,155,47"
            : "34,199,255";
      if (forming) {
        particleContext.beginPath();
        particleContext.moveTo(previous.x, previous.y);
        particleContext.lineTo(x, y);
        particleContext.strokeStyle = `rgba(${color},${alpha * (particle.size > 2.5 ? .62 : .28)})`;
        particleContext.lineWidth = particle.size > 2.5 ? 1.5 : .65;
        particleContext.stroke();
      }
      particleContext.beginPath();
      particleContext.arc(x, y, particle.size * (forming ? 1.3 : 1), 0, Math.PI * 2);
      particleContext.fillStyle = `rgba(${color},${alpha})`;
      particleContext.fill();
    }
    if (forming) drawFormationEnergy(now, rawProgress);
    else drawAmbientRings(now);
    particleContext.globalCompositeOperation = "source-over";
  }
  requestAnimationFrame(drawParticleField);
}

if (characterImage.complete && characterImage.naturalWidth) prepareVisualParticles();
else characterImage.addEventListener("load", prepareVisualParticles, { once: true });
let particleResizeTimer: number | undefined;
function prepareVisualParticlesForCurrentScene() {
  if (particleResizeTimer !== undefined) window.clearTimeout(particleResizeTimer);
  particleResizeTimer = undefined;
  prepareVisualParticles();
}
new ResizeObserver(() => {
  // Re-sampling the character into particles scans the full window canvas;
  // debounce so a live resize does not do it every frame.
  if (particleResizeTimer !== undefined) window.clearTimeout(particleResizeTimer);
  particleResizeTimer = window.setTimeout(() => {
    particleResizeTimer = undefined;
    prepareVisualParticles();
  }, 180);
}).observe(shell);
requestAnimationFrame(drawParticleField);
reducedMotionQuery.addEventListener("change", () => {
  if (reducedMotionQuery.matches) {
    visualParticles = [];
    clearParticleField();
  } else {
    prepareVisualParticles();
  }
});

const analyserSamples = new WeakMap<AnalyserNode, Uint8Array<ArrayBuffer>>();
const frequencySamples = new WeakMap<AnalyserNode, Uint8Array<ArrayBuffer>>();
function analyserLevel(analyser: AnalyserNode | null) {
  if (!analyser) return 0;
  let samples = analyserSamples.get(analyser);
  if (!samples || samples.length !== analyser.fftSize) {
    samples = new Uint8Array(analyser.fftSize);
    analyserSamples.set(analyser, samples);
  }
  analyser.getByteTimeDomainData(samples);
  let energy = 0;
  for (const sample of samples) {
    const normalized = (sample - 128) / 128;
    energy += normalized * normalized;
  }
  return Math.min(1, Math.sqrt(energy / samples.length) * 5);
}

function bandEnergy(
  samples: Uint8Array<ArrayBuffer>,
  binWidth: number,
  minimumHz: number,
  maximumHz: number,
) {
  const first = Math.max(0, Math.floor(minimumHz / binWidth));
  const last = Math.min(samples.length, Math.ceil(maximumHz / binWidth));
  let energy = 0;
  for (let index = first; index < last; index += 1) {
    const amplitude = samples[index] / 255;
    energy += amplitude * amplitude;
  }
  return last > first ? Math.sqrt(energy / (last - first)) : 0;
}

function speechFrame(
  analyser: AnalyserNode | null,
  level: number,
  previousLevel: number,
): SpeechFrame {
  if (!analyser) return { level: 0, low: 0, mid: 0, high: 0 };
  let samples = frequencySamples.get(analyser);
  if (!samples || samples.length !== analyser.frequencyBinCount) {
    samples = new Uint8Array(analyser.frequencyBinCount);
    frequencySamples.set(analyser, samples);
  }
  analyser.getByteFrequencyData(samples);
  const binWidth = (audioContext?.sampleRate ?? 48_000) / analyser.fftSize;
  return {
    level,
    low: bandEnergy(samples, binWidth, 90, 420),
    mid: bandEnergy(samples, binWidth, 420, 1_800),
    high: bandEnergy(samples, binWidth, 1_800, 5_200),
    transient: Math.min(1, Math.max(0, level - previousLevel) * 5),
  };
}

function previewSpeechFrame(time: number): SpeechFrame {
  const vowel = (Math.sin(time / 118) + 1) / 2;
  const sibilant = Math.max(0, Math.sin(time / 73 + 1.2));
  return {
    level: state.level,
    low: 0.24 + vowel * 0.66,
    mid: 0.32 + vowel * 0.58,
    high: 0.08 + sibilant * 0.82,
    transient: Math.max(0, Math.sin(time / 91)) * 0.3,
  };
}

let jawPose: JawPose = { ...CLOSED_JAW_POSE };
let previousSpeakerLevel = 0;
let lastAudioMeterAt = performance.now();
function updateJawPose(target: JawPose, now: number) {
  jawPose = advanceJawPose(jawPose, target, Math.min(50, now - lastAudioMeterAt));
  lastAudioMeterAt = now;
  shell.style.setProperty("--jaw-open", jawPose.open.toFixed(4));
  shell.style.setProperty("--jaw-wide", jawPose.wide.toFixed(4));
  shell.style.setProperty("--jaw-round", jawPose.round.toFixed(4));
}

function closeJaw() {
  jawPose = { ...CLOSED_JAW_POSE };
  previousSpeakerLevel = 0;
  shell.style.setProperty("--jaw-open", "0");
  shell.style.setProperty("--jaw-wide", "0");
  shell.style.setProperty("--jaw-round", "0");
}

function updateAudioMeters() {
  const now = performance.now();
  if (!currentWindow) {
    const time = now;
    state.level = state.mode === "speaking"
      ? .52 + Math.sin(time / 125) * .16
      : state.mode === "working"
        ? .2 + Math.sin(time / 310) * .08
        : state.mode === "listening"
          ? .08 + Math.sin(time / 430) * .035
          : 0;
    shell.style.setProperty("--voice-pulse", String(1 + state.level * .05));
    shell.style.setProperty("--voice-glow", String(.45 + state.level * .55));
    const target = state.mode === "speaking"
      ? targetJawPose(previewSpeechFrame(time))
      : CLOSED_JAW_POSE;
    updateJawPose(target, now);
    requestAnimationFrame(updateAudioMeters);
    return;
  }
  const micLevel = analyserLevel(microphoneAnalyser);
  const speakerLevel = analyserLevel(remoteAnalyser);
  state.level = Math.max(state.level * .9, micLevel, speakerLevel);
  shell.style.setProperty("--voice-pulse", String(1 + state.level * .05));
  shell.style.setProperty("--voice-glow", String(.45 + state.level * .55));
  updateJawPose(
    targetJawPose(speechFrame(remoteAnalyser, speakerLevel, previousSpeakerLevel)),
    now,
  );
  previousSpeakerLevel = speakerLevel;
  if (state.directVoice?.voiceActive && !state.agentWorking) {
    if (speakerLevel > 0.08 && state.mode !== "speaking") setMode("speaking");
    if (speakerLevel < 0.025 && state.mode === "speaking") setMode("listening");
  }
  requestAnimationFrame(updateAudioMeters);
}
updateAudioMeters();

function updateVoiceInfo(info: DirectVoice) {
  state.directVoice = info;
  mic.classList.toggle("active", info.voiceActive);
  const phaseKeys: Record<string, TranslationKey> = {
    standby: "voiceStandby",
    connected: "voiceConnected",
    error: "voiceError",
    closed: "voiceClosedState",
    starting: "voiceStartingState",
    stopping: "voiceStoppingState",
  };
  const phase = phaseKeys[info.phase] ? t(phaseKeys[info.phase]) : info.phase;
  $("#voice-auth").textContent = info.codexConnected
    ? `${info.protocol} · ${info.voiceActive ? t("voiceConnected") : phase}`
    : `${info.protocol} · ${t("voiceStandby")}`;
  if (info.threadId) {
    state.session = { threadId: info.threadId, cwd: workspace };
    setPlainText($("#thread-id"), info.threadId);
    localStorage.setItem(`${THREAD_KEY_PREFIX}${workspace}`, info.threadId);
  }
}

function updateWakeStatus(status: WakeStatus) {
  const authorizationKeys: Record<string, TranslationKey> = {
    denied: "authorizationDenied",
    restricted: "authorizationRestricted",
    notDetermined: "authorizationPending",
  };
  $("#wake-auth").textContent = status.ready
    ? t("wakeReady")
    : status.authorization === "authorized"
      ? t("wakeRearming")
      : authorizationKeys[status.authorization]
        ? t(authorizationKeys[status.authorization])
        : status.authorization;
}

function failAgentTurn(detail: string) {
  state.agentWorking = false;
  triggerCharacterAction("error");
  setMode("degraded");
  banner.hidden = false;
  setPlainText($("#degraded-copy"), detail);
  setPlainText(response, detail);
  dropLiveCaret();
  pushLyric("system", detail);
}

async function handle(message: Message) {
  if (message.id !== undefined && message.method) {
    triggerCharacterAction("approval", 1800);
    approvalQueue.push({ id: message.id, method: String(message.method), params: message.params });
    presentNextApproval();
    return;
  }
  const method = message.method, params = message.params;
  if (method === "thread/realtime/sdp") {
    if (!peer || !params?.sdp) return;
    try {
      await peer.setRemoteDescription({ type: "answer", sdp: params.sdp });
    } catch (error) {
      triggerCharacterAction("error");
      setMode("degraded");
      setLocalizedText(response, "sdpConnectionFailed", { detail: String(error) });
    }
  } else if (method === "thread/realtime/started") {
    updateVoiceInfo({
      codexConnected: true,
      voiceActive: true,
      phase: "connected",
      protocol: "Codex app-server V3 · WebRTC",
      threadId: params?.threadId,
      realtimeSessionId: params?.realtimeSessionId,
    });
    banner.hidden = true;
    setMode("listening");
    triggerCharacterAction("acknowledge");
    setLocalizedText(response, "voiceOnline");
    pushLyric("system", t("voiceOnlineLyric"));
  } else if (method === "thread/realtime/transcript/delta") {
    const delta = typeof params?.delta === "string" ? params.delta : "";
    if (params?.role === "assistant") {
      assistantTranscriptBuffer += delta;
      setPlainText(response, assistantTranscriptBuffer);
      updateLiveLyric("jarvis", assistantTranscriptBuffer, "realtime");
      if (!state.agentWorking) setMode("speaking");
    } else {
      userTranscriptBuffer += delta;
      setPlainText(transcript, userTranscriptBuffer);
      updateLiveLyric("user", userTranscriptBuffer, "realtime");
      if (!state.agentWorking) setMode("listening");
    }
  } else if (method === "thread/realtime/transcript/done") {
    const text = typeof params?.text === "string" ? params.text.trim() : "";
    if (params?.role === "assistant") {
      if (text) setPlainText(response, text);
      finalizeLiveLyric("jarvis", text || assistantTranscriptBuffer, "realtime");
      assistantTranscriptBuffer = "";
      if (!state.agentWorking) setMode("listening");
    } else {
      if (text) setPlainText(transcript, text);
      finalizeLiveLyric("user", text || userTranscriptBuffer, "realtime");
      userTranscriptBuffer = "";
      if (text) triggerCharacterAction("acknowledge");
    }
  } else if (method === "thread/realtime/itemAdded") {
    const itemType = String(params?.item?.type ?? "");
    if (itemType.includes("handoff") || itemType.includes("delegation")) {
      setMode("working");
    }
  } else if (method === "error") {
    const detail = params?.error?.message ?? params?.message ?? t("codexTaskFailed");
    if (params?.willRetry === true) {
      setLocalizedText(response, "codexRetrying", { detail });
      setMode("working");
    } else {
      failAgentTurn(detail);
    }
  } else if (method === "thread/realtime/error") {
    const detail = params?.message ?? t("voiceRealtimeError");
    failAgentTurn(detail);
  } else if (method === "thread/realtime/closed") {
    cleanupPeer();
    updateVoiceInfo({
      codexConnected: true,
      voiceActive: false,
      phase: "closed",
      protocol: "Codex app-server V3 · WebRTC",
      threadId: params?.threadId ?? state.session?.threadId,
    });
    if (!state.manualStop) {
      setMode("ready");
      setLocalizedText(response, "voiceClosed");
      dropLiveCaret();
      pushLyric("system", t("voiceClosedLyric"));
      await armWakeListener();
    }
  } else if (method === "turn/started") {
    if (state.manualStop) return;
    agentMessageBuffer = "";
    finalizedAgentMessage = "";
    agentHistoryUsesRealtime = state.directVoice?.voiceActive === true;
    state.agentWorking = true;
    setMode("working");
  } else if (method === "item/agentMessage/delta") {
    const delta = typeof params?.delta === "string" ? params.delta : "";
    agentMessageBuffer += delta;
    if (agentMessageBuffer) setPlainText(response, agentMessageBuffer);
    if (agentMessageBuffer) {
      updateLiveLyric(
        "jarvis",
        agentMessageBuffer,
        "agent",
        mirrorAgentTranscriptToHistory(),
      );
    }
  } else if (method === "turn/completed") {
    if (params?.turn?.status === "failed") {
      failAgentTurn(params.turn.error?.message ?? t("codexTaskFailed"));
      return;
    }
    state.agentWorking = false;
    finalizeAgentLyric(agentMessageBuffer);
    agentMessageBuffer = "";
    dropLiveCaret();
    if (!state.manualStop) triggerCharacterAction("complete", 1400);
    setMode(state.manualStop ? "stopped" : state.directVoice?.voiceActive ? "listening" : "ready");
  } else if (method === "item/started") {
    const activity = describeToolActivity(params?.item);
    if (activity && !state.manualStop) pushLyric("system", activity);
  } else if (method === "item/completed") {
    if (params?.item?.type === "agentMessage") {
      const text = typeof params.item.text === "string" ? params.item.text : agentMessageBuffer;
      if (text) setPlainText(response, text);
      finalizeAgentLyric(text);
      agentMessageBuffer = "";
    }
  }
}

async function waitForIceGathering(connection: RTCPeerConnection) {
  if (connection.iceGatheringState === "complete") return;
  await new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      connection.removeEventListener("icegatheringstatechange", changed);
      reject(new Error("WebRTC ICE gathering timed out"));
    }, 12_000);
    const changed = () => {
      if (connection.iceGatheringState !== "complete") return;
      window.clearTimeout(timer);
      connection.removeEventListener("icegatheringstatechange", changed);
      resolve();
    };
    connection.addEventListener("icegatheringstatechange", changed);
  });
}

function attachAnalyser(stream: MediaStream, target: "microphone" | "remote") {
  audioContext ??= new AudioContext();
  const analyser = audioContext.createAnalyser();
  analyser.fftSize = target === "remote" ? 1024 : 512;
  analyser.smoothingTimeConstant = target === "remote" ? 0.08 : 0.35;
  audioContext.createMediaStreamSource(stream).connect(analyser);
  if (target === "microphone") microphoneAnalyser = analyser;
  else remoteAnalyser = analyser;
}

function cleanupPeer() {
  peer?.close();
  peer = null;
  microphoneStream?.getTracks().forEach((track) => track.stop());
  microphoneStream = null;
  remoteStream?.getTracks().forEach((track) => track.stop());
  remoteStream = null;
  voiceAudio.pause();
  voiceAudio.srcObject = null;
  microphoneAnalyser = null;
  remoteAnalyser = null;
  closeJaw();
}

const sleep = (milliseconds: number) =>
  new Promise<void>((resolve) => window.setTimeout(resolve, milliseconds));

function isNotAllowedError(error: unknown) {
  return error instanceof DOMException
    ? error.name === "NotAllowedError"
    : String(error).includes("NotAllowedError");
}

async function acquireMicrophone(coldStart: boolean) {
  const attempts = coldStart ? 6 : 1;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (error) {
      if (!coldStart || !isNotAllowedError(error) || attempt === attempts) throw error;
      setLocalizedText(response, "waitingMicrophone", { attempt, total: attempts - 1 });
      await sleep(700);
    }
  }
  throw new Error(t("microphoneInitFailed"));
}

async function startDirectVoice({ coldStart = false } = {}) {
  if (!currentWindow) {
    setMode("voice-starting");
    window.setTimeout(() => setMode("listening"), FORMATION_DURATION);
    return;
  }
  if (voiceStartInFlight || peer || state.directVoice?.voiceActive) return;
  voiceStartInFlight = true;
  state.manualStop = false;
  recoverableColdStartError = false;
  setMode("voice-starting");
  banner.hidden = true;
  setLocalizedText(response, "voiceConnecting");
  try {
    const microphoneAuthorization = await invoke<string>("request_microphone_permission");
    if (microphoneAuthorization !== "authorized") {
      throw new Error(t("microphonePermission"));
    }
    await invoke("disarm_wake_listener");
    if (coldStart) {
      // A newly created WKWebView can reject an otherwise-authorized
      // getUserMedia call until its first visible/focused render cycle.
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      await sleep(900);
    }
    microphoneStream = await acquireMicrophone(coldStart);
    attachAnalyser(microphoneStream, "microphone");

    const connection = new RTCPeerConnection();
    peer = connection;
    const track = microphoneStream.getAudioTracks()[0];
    if (!track) throw new Error(t("microphoneTrackMissing"));
    connection.addTrack(track, microphoneStream);
    connection.createDataChannel("oai-events");
    connection.ontrack = (event) => {
      remoteStream = event.streams[0] ?? new MediaStream([event.track]);
      voiceAudio.srcObject = remoteStream;
      attachAnalyser(remoteStream, "remote");
      void audioContext?.resume();
      void voiceAudio.play();
    };
    connection.onconnectionstatechange = () => {
      if (connection.connectionState === "failed") {
        void recoverFailedVoiceConnection(connection);
      }
    };
    const offer = await connection.createOffer();
    await connection.setLocalDescription(offer);
    await waitForIceGathering(connection);
    const sdp = connection.localDescription?.sdp;
    if (!sdp) throw new Error(t("sdpMissing"));

    const info = await invoke<DirectVoice>("start_codex_voice", {
      cwd: workspace,
      threadId: savedThreadId(),
      permissionMode,
      sdp,
      voice: selectedVoice,
    });
    updateVoiceInfo(info);
  } catch (error) {
    cleanupPeer();
    recoverableColdStartError = coldStart && isNotAllowedError(error);
    setMode("degraded");
    banner.hidden = false;
    setPlainText($("#degraded-copy"), String(error));
    setPlainText(response, String(error));
    await armWakeListener();
  } finally {
    voiceStartInFlight = false;
  }
}

async function stopDirectVoice() {
  try {
    const info = await invoke<DirectVoice>("stop_codex_voice");
    updateVoiceInfo(info);
  } finally {
    cleanupPeer();
  }
}

async function stopDirectVoiceAndRearm() {
  try {
    await stopDirectVoice();
  } finally {
    if (!state.manualStop) {
      setMode("ready");
      await armWakeListener();
    }
  }
}

async function recoverFailedVoiceConnection(connection: RTCPeerConnection) {
  if (peer !== connection || voiceRecoveryInFlight) return;
  voiceRecoveryInFlight = true;
  setMode("degraded");
  banner.hidden = false;
  setLocalizedText($("#degraded-copy"), "voiceWebrtcFailed");
  setLocalizedText(response, "voiceWebrtcFailed");
  try {
    await stopDirectVoice();
  } catch {
    cleanupPeer();
  } finally {
    if (!state.manualStop) await armWakeListener();
    voiceRecoveryInFlight = false;
  }
}

if (currentWindow) {
  await listen<Message>("codex-event", ({ payload }) => void handle(payload));
  await listen("jarvis-tray-wake", () => void startDirectVoice());
  await listen("jarvis-tray-stop", () => void stopAllActivity());
  await listen("jarvis-tray-settings", () => {
    void openSettings();
  });
  await listen<SceneMode>("jarvis-scene-mode", ({ payload }) => {
    const nextMode = payload === "compact" ? "compact" : "full";
    void applyBackendSceneMode(nextMode);
  });
  await listen<WakeStatus>("jarvis-wake-status", ({ payload }) => {
    state.wake = payload;
    updateWakeStatus(payload);
    if (payload.ready) {
      if (recoverableColdStartError && state.mode === "degraded") {
        recoverableColdStartError = false;
        banner.hidden = true;
        setMode("ready");
      }
      if (state.mode === "ready") {
        setLocalizedText(response, "readyForWake");
      }
    }
  });
  await listen<WakeEvent>("jarvis-wake", ({ payload }) => {
    setLocalizedText(transcript, "helloJarvis");
    state.manualStop = false;
    if (!payload.ok) {
      setMode("degraded");
      banner.hidden = false;
      if (payload.error) {
        setPlainText($("#degraded-copy"), payload.error);
        setPlainText(response, payload.error);
      } else {
        setLocalizedText($("#degraded-copy"), "voiceOpenFailed");
        setLocalizedText(response, "voiceOpenFailed");
      }
      return;
    }
    banner.hidden = true;
    void startDirectVoice({ coldStart: payload.cold === true });
  });
}
$("#command-form").addEventListener("submit", async (event) => {
  event.preventDefault(); const input = $("#command-input") as HTMLInputElement, text = input.value.trim();
  if (!text) return;
  state.manualStop = false;
  setPlainText(transcript, text);
  dropLiveCaret();
  // Realtime Voice echoes appended text through transcript events. Keep this
  // line live so the echo updates and finalizes the existing subtitle.
  pushLyric("user", text, state.directVoice?.voiceActive === true, "input");
  input.value = "";
  if (!currentWindow) {
    setLocalizedText(response, "previewTextWorking");
    setMode("working");
    return;
  }
  if (state.directVoice?.voiceActive) {
    setLocalizedText(response, "voiceTextInjected");
    try { await invoke("append_codex_voice_text", { text }); }
    catch (error) { failAgentTurn(String(error)); }
    return;
  }
  try {
    if (!state.session) {
      state.session = await invoke<Session>("start_jarvis", {
        cwd: workspace,
        threadId: savedThreadId(),
        permissionMode,
      });
      localStorage.setItem(`${THREAD_KEY_PREFIX}${workspace}`, state.session.threadId);
      setPlainText($("#thread-id"), state.session.threadId);
    }
    setMode("working");
    await invoke("send_text", { text });
  } catch (error) {
    failAgentTurn(String(error));
  }
});
mic.addEventListener("click", () => {
  if (state.directVoice?.voiceActive || peer) void stopDirectVoiceAndRearm();
  else void startDirectVoice();
});
async function stopAllActivity() {
  triggerCharacterAction("error", 700);
  state.manualStop = true; setMode("stopped");
  state.agentWorking = false;
  if (!currentWindow) return;
  if (state.directVoice?.voiceActive || peer) {
    try { await stopDirectVoice(); } catch { /* task interruption still continues */ }
  }
  try { await invoke("stop_all"); } catch { /* there may be no active runtime */ }
  await armWakeListener();
}
$("#stop").addEventListener("click", () => void stopAllActivity());
function syncPermissionControls() {
  const input = document.querySelector<HTMLInputElement>(
    `input[name="permission-mode"][value="${permissionMode}"]`,
  );
  if (input) input.checked = true;
  $("#permission-mode-label").textContent = t(permissionLabelKeys[permissionMode]);
}

function voiceDisplayName(voice: string) {
  return voice ? `${voice[0].toUpperCase()}${voice.slice(1)}` : voice;
}

function renderVoiceOptions(catalog: VoiceCatalog) {
  const select = $("#voice-setting") as HTMLSelectElement;
  const voices = catalog.voices.length ? catalog.voices : [FALLBACK_VOICE];
  select.replaceChildren(...voices.map((voice) => {
    const option = document.createElement("option");
    option.value = voice;
    option.textContent = voiceDisplayName(voice);
    return option;
  }));
  select.value = voices.includes(selectedVoice)
    ? selectedVoice
    : voices.includes(catalog.defaultVoice) ? catalog.defaultVoice : voices[0];
}

async function loadVoiceOptions() {
  if (voiceCatalogLoaded || !currentWindow) return;
  const select = $("#voice-setting") as HTMLSelectElement;
  select.disabled = true;
  select.setAttribute("aria-busy", "true");
  try {
    const catalog = await invoke<VoiceCatalog>("list_codex_voices", {
      cwd: workspace,
      permissionMode,
    });
    renderVoiceOptions(catalog);
    voiceCatalogLoaded = true;
  } catch {
    renderVoiceOptions({ voices: [selectedVoice], defaultVoice: selectedVoice });
  } finally {
    select.disabled = false;
    select.removeAttribute("aria-busy");
  }
}

async function openSettings() {
  if (historyIsOpen()) setHistoryOpen(false, false);
  syncPermissionControls();
  if (currentWindow) {
    try { ($("#autostart-setting") as HTMLInputElement).checked = await invoke<boolean>("autostart_enabled"); }
    catch { /* autostart plugin unavailable */ }
  }
  if (!settings.open) {
    settings.showModal();
    settings.focus({ preventScroll: true });
    ($("#settings-body") as HTMLElement).scrollTop = 0;
  }
  void loadVoiceOptions();
}
$("#settings").addEventListener("click", () => void openSettings());
// Frameless window: custom controls replace the native titlebar.
$("#win-minimize").addEventListener("click", () => void currentWindow?.minimize());
$("#win-hide").addEventListener("click", () => void currentWindow?.hide());
const quitButton = $("#win-quit") as HTMLButtonElement;
function disarmQuit() {
  quitArmed = false;
  quitButton.classList.remove("arming");
  quitButton.textContent = "✕";
  quitButton.title = t("quitJarvis");
  quitButton.setAttribute("aria-label", t("quitJarvis"));
  scheduleControlsHide();
}
quitButton.addEventListener("click", async () => {
  if (!currentWindow) return;
  if (!quitArmed) {
    quitArmed = true;
    revealControls();
    quitButton.classList.add("arming");
    quitButton.textContent = "✓";
    quitButton.title = t("confirmQuit");
    quitButton.setAttribute("aria-label", t("confirmQuit"));
    quitArmTimer = window.setTimeout(disarmQuit, 2600);
    return;
  }
  window.clearTimeout(quitArmTimer);
  quitArmed = false;
  quitButton.disabled = true;
  setLocalizedText(response, "closingJarvis");
  try { await invoke("quit_jarvis"); }
  catch {
    quitButton.disabled = false;
    disarmQuit();
  }
});
// Keep drag surfaces reachable while the frameless HUD chrome is hidden.
shell.addEventListener("mousedown", (event) => {
  if (event.button !== 0 || !currentWindow) return;
  const target = event.target as Element | null;
  if (target?.closest("button, input, select, textarea, a, label")) return;
  if (!target?.closest(".window-drag-handle, .character-rig, [data-window-drag-surface]")) return;
  event.preventDefault();
  void currentWindow.startDragging();
});
$("#close-settings").addEventListener("click", () => settings.close());
$("#new-thread").addEventListener("click", async () => {
  const button = $("#new-thread") as HTMLButtonElement;
  button.disabled = true;
  state.manualStop = true;
  settings.close();
  setLocalizedText(response, "creatingThread");
  try {
    if (state.directVoice?.voiceActive || peer) {
      try { await stopDirectVoice(); } catch { cleanupPeer(); }
    }
    try { await invoke("stop_all"); } catch { /* no active runtime */ }
    await invoke("shutdown");
    const freshSession = await invoke<Session>("start_jarvis", {
      cwd: workspace,
      threadId: null,
      permissionMode,
    });
    state.session = freshSession;
    state.directVoice = null;
    localStorage.setItem(`${THREAD_KEY_PREFIX}${workspace}`, freshSession.threadId);
    setPlainText($("#thread-id"), freshSession.threadId);
    userTranscriptBuffer = "";
    assistantTranscriptBuffer = "";
    agentMessageBuffer = "";
    finalizedAgentMessage = "";
    clearConversationHistory();
    setLocalizedText(transcript, "newThreadUtterance");
    setLocalizedText(response, "freshThreadCreated");
    pushLyric("system", t("freshThreadLyric"));
    setMode("ready");
  } catch (error) {
    try { await invoke("shutdown"); } catch { /* already stopped */ }
    state.session = null;
    state.directVoice = null;
    setMode("degraded");
    setLocalizedText(response, "freshThreadFailed", { detail: String(error) });
  } finally {
    button.disabled = false;
    await armWakeListener();
  }
});
$("#save-settings").addEventListener("click", async () => {
  const nextWorkspace = ($("#workspace-setting") as HTMLInputElement).value.trim();
  if (!nextWorkspace) return;
  const selectedPermission = document.querySelector<HTMLInputElement>(
    'input[name="permission-mode"]:checked',
  )?.value as PermissionMode | undefined;
  const nextPermission = selectedPermission ?? permissionMode;
  const nextVoice = ($("#voice-setting") as HTMLSelectElement).value || selectedVoice;
  if (nextVoice !== selectedVoice) {
    selectedVoice = nextVoice;
    localStorage.setItem(VOICE_KEY, selectedVoice);
    setLocalizedText(response, "voiceSaved", { voice: voiceDisplayName(selectedVoice) });
  }
  if (nextWorkspace !== workspace) {
    localStorage.setItem(WORKSPACE_KEY, nextWorkspace);
    setLocalizedText(response, "workspaceSaved");
  }
  if (nextPermission !== permissionMode) {
    state.manualStop = true;
    if (state.directVoice?.voiceActive || peer) {
      try { await stopDirectVoice(); } catch { cleanupPeer(); }
    }
    try { await invoke("stop_all"); } catch { /* no active runtime */ }
    await invoke("shutdown");
    permissionMode = nextPermission;
    // Only "safe" and "auto" survive a restart; "full" is session-scoped.
    if (permissionMode !== "full") localStorage.setItem(PERMISSION_KEY, permissionMode);
    state.session = null;
    state.directVoice = null;
    syncPermissionControls();
    setMode("ready");
    setLocalizedText(response, "permissionChanged", () => ({
      permission: t(permissionLabelKeys[permissionMode]),
    }));
    await armWakeListener();
  }
  if (currentWindow) {
    const autostartChecked = ($("#autostart-setting") as HTMLInputElement).checked;
    try {
      await invoke("set_autostart", { enabled: autostartChecked });
      localStorage.setItem(AUTOSTART_KEY, autostartChecked ? "on" : "off");
    } catch (error) {
      setLocalizedText(response, "autostartFailed", { detail: String(error) });
    }
  }
  settings.close();
});
for (const [selector, approved] of [["#approve", true], ["#deny", false]] as const) {
  $(selector).addEventListener("click", async () => {
    const next = approvalQueue.shift();
    approval.close();
    if (next) {
      try { await invoke("resolve_server_request", { requestId: next.id, approved }); }
      catch { /* request already resolved or runtime restarted */ }
    }
    presentNextApproval();
  });
}

await applyLanguage(appLanguage, false);

if (currentWindow) {
  try {
    setSceneMode(await invoke<SceneMode>("current_scene_mode"));
    workspace = localStorage.getItem(WORKSPACE_KEY)
      ?? await invoke<string>("default_workspace");
    localStorage.setItem(WORKSPACE_KEY, workspace);
    setLocalizedText($("#thread-id"), "notStarted");
    ($("#workspace-setting") as HTMLInputElement).value = workspace;
    syncPermissionControls();
    setMode("ready");
    // Apply the manual-start default once, including upgrades that may have
    // inherited the previous automatic opt-in. Settings remain user-controlled.
    if (localStorage.getItem(AUTOSTART_POLICY_KEY) === null) {
      try {
        await invoke("set_autostart", { enabled: false });
        localStorage.setItem(AUTOSTART_KEY, "off");
        localStorage.setItem(AUTOSTART_POLICY_KEY, "manual");
      } catch { /* Retry next launch if the LaunchAgent is unavailable. */ }
    }
    const backgroundStart = await invoke<boolean>("startup_is_background");
    if (!backgroundStart) {
      const microphoneAuthorization = await invoke<string>("request_microphone_permission");
      if (microphoneAuthorization !== "authorized") {
        setMode("degraded");
        banner.hidden = false;
        setLocalizedText($("#degraded-copy"), "microphonePermission");
      }
    }
    updateVoiceInfo(await invoke<DirectVoice>("direct_voice_status"));
    // A cold wake must release the freshly spawned listener before WebRTC
    // grabs the microphone, so consume it before arming a new one.
    if (await invoke<boolean>("consume_cold_wake")) {
      setLocalizedText(transcript, "helloJarvis");
    } else {
      await armWakeListener();
    }
  } catch (error) {
    setMode("stopped");
    setLocalizedText(response, "startupFailed", { detail: String(error) });
  }
} else {
  workspace = t("previewWorkspace");
  setLocalizedText($("#thread-id"), "previewOnly");
  ($("#workspace-setting") as HTMLInputElement).value = workspace;
  setLocalizedText($("#wake-auth"), "previewDisconnected");
  setLocalizedText($("#voice-auth"), "previewDisconnected");
  setLocalizedText(transcript, visualPreviewMode === "stopped" ? "stopUtterance" : "helloJarvis");
  const previewResponseKey: TranslationKey = visualPreviewMode === "voice-starting"
    ? "previewForming"
    : visualPreviewMode === "working"
      ? "previewWorking"
      : visualPreviewMode === "speaking"
        ? "previewSpeaking"
        : visualPreviewMode === "stopped"
          ? "previewStopped"
          : "previewReady";
  setLocalizedText(response, previewResponseKey);
  setMode(visualPreviewMode);
  if (["acknowledge", "approval", "complete", "error"].includes(previewActionValue ?? "")) {
    window.setTimeout(() => triggerCharacterAction(previewActionValue as CharacterAction, 1800), 180);
  }
  if (["listening", "speaking", "working"].includes(visualPreviewMode)) {
    const previewConversation: Array<[LyricRole, string]> = [
      ["user", t("previewUserOne")],
      ["jarvis", t("previewJarvisOne")],
      ["system", t("previewSystemConnected")],
      ["jarvis", t("previewJarvisTwo")],
      ["user", t("previewUserTwo")],
      ["jarvis", t("previewJarvisThree")],
      ["user", t("previewUserThree")],
      ["jarvis", t("previewJarvisFour")],
      ["user", t("previewUserFour")],
      ["jarvis", visualPreviewMode === "working"
        ? t("previewJarvisWorking")
        : t("previewJarvisReady")],
    ];
    for (const [role, text] of previewConversation) pushLyric(role, text);
    if (visualPreviewMode === "speaking") pushLyric("system", t("voiceOnlineLyric"));
  }
  if (previewParams.get("history") === "1") setHistoryOpen(true, false);
  if (previewParams.get("settings") === "1") void openSettings();
}

async function armWakeListener() {
  try {
    state.wake = await invoke<WakeStatus>("arm_wake_listener");
    updateWakeStatus(state.wake);
    if (["denied", "restricted"].includes(state.wake.authorization)) {
      setMode("degraded");
      banner.hidden = false;
      setLocalizedText($("#degraded-copy"), "microphoneAndSpeechPermission");
    }
  } catch (error) {
    setPlainText($("#wake-auth"), String(error));
  }
}
