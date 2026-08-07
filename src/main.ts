import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import "./style.css";

type Mode = "booting" | "ready" | "voice-starting" | "listening" | "working" | "speaking" | "degraded" | "stopped";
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

const state = {
  mode: "booting" as Mode,
  session: null as Session | null,
  directVoice: null as DirectVoice | null,
  wake: null as WakeStatus | null,
  level: 0,
  manualStop: false,
  agentWorking: false,
};

const WORKSPACE_KEY = "jarvis.workspace";
const THREAD_KEY_PREFIX = "jarvis.threadId:";
const PERMISSION_KEY = "jarvis.permissionMode";
const AUTOSTART_KEY = "jarvis.autostart";
const AUTOSTART_POLICY_KEY = "jarvis.autostartPolicy:v1";
const permissionLabels: Record<PermissionMode, string> = {
  safe: "安全模式 · 需要时确认",
  auto: "自动办公 · 当前目录自主执行",
  full: "完全访问 · 高风险",
};
function storedPermissionMode(): PermissionMode {
  const value = localStorage.getItem(PERMISSION_KEY);
  // "full" is never persisted: it applies to the current run only and falls
  // back to "auto" on the next launch.
  return value === "safe" ? value : "auto";
}
let workspace = "";
let permissionMode = storedPermissionMode();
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
let recoverableColdStartError = false;
const voiceAudio = new Audio();
voiceAudio.autoplay = true;
const previewParams = new URLSearchParams(window.location.search);
const tauriInternals = (window as Window & { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__;
const currentWindow = typeof tauriInternals?.invoke === "function" ? getCurrentWindow() : null;
const previewModeValue = previewParams.get("preview");
const previewActionValue = previewParams.get("action");
const visualPreviewMode: Mode = ["booting", "ready", "voice-starting", "listening", "working", "speaking", "degraded", "stopped"].includes(previewModeValue ?? "")
  ? previewModeValue as Mode
  : "ready";
if (!currentWindow) {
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
<main class="shell" data-mode="booting">
  <canvas id="particle-field" width="1440" height="900" aria-hidden="true"></canvas>
  <div id="window-drag-handle" class="window-drag-handle" aria-hidden="true"><i></i></div>
  <header class="topbar hud-panel">
    <div class="brand"><i></i><strong>JARVIS</strong><span></span><em>CODEX VOICE SYSTEM</em></div>
    <div class="status"><i></i><b id="mode-label">INITIALIZING</b></div>
    <button id="settings" class="icon-button" aria-label="设置" title="设置">⌘</button>
    <div class="window-controls">
      <button id="win-quit" class="icon-button danger" aria-label="退出 Jarvis" title="退出 Jarvis">✕</button>
      <button id="win-minimize" class="icon-button" aria-label="最小化" title="最小化">–</button>
      <button id="win-hide" class="icon-button" aria-label="隐藏窗口" title="隐藏窗口">▾</button>
    </div>
  </header>
  <section class="stage">
    <div class="avatar-window">
      <div class="character-aura"></div>
      <div class="character-rig">
        <div class="assembly-orbits" aria-hidden="true"><i></i><i></i><i></i></div>
        <div class="armor-shards" aria-hidden="true"></div>
        <img id="jarvis-character" class="helmet-character" src="/assets/jarvis-character-v2.png" alt="Jarvis holographic helmet" draggable="false">
        <div class="helmet-scan"></div>
        <div class="assembly-flash" aria-hidden="true"></div>
      </div>
      <canvas id="wave" width="900" height="120"></canvas>
    </div>
    <div class="identity"><span>JARVIS CORE</span><b id="identity-state">SYSTEM BOOT</b></div>
    <button id="history-trigger" class="history-trigger" aria-label="查看完整聊天记录" aria-controls="history-hud" aria-expanded="false">
      <span class="history-trigger-label"><i></i>LIVE TRANSCRIPT</span>
      <span class="lyrics" id="lyrics" aria-live="polite"></span>
      <span class="history-trigger-hint">点击查看完整记录 ↗</span>
      <b id="history-unseen" hidden>0</b>
    </button>
  </section>
  <aside class="workers">
    <article class="worker active" data-role="orchestrator"><span>›_</span><div><b>Codex</b><small>Connecting</small></div><i></i></article>
    <article class="worker" data-role="developer"><span>⌬</span><div><b>Developer</b><small>Standby</small></div><i></i></article>
    <article class="worker" data-role="researcher"><span>⌕</span><div><b>Researcher</b><small>Standby</small></div><i></i></article>
    <article class="worker" data-role="reviewer"><span>✓</span><div><b>Reviewer</b><small>Standby</small></div><i></i></article>
  </aside>
  <section class="dialogue hud-panel">
    <b>YOU</b><p id="user-transcript">“嗨，Jarvis”</p>
    <b class="jarvis">JARVIS</b><p id="assistant-transcript">正在连接 Codex 原生任务线程…</p>
  </section>
  <div id="history-backdrop" class="history-backdrop" aria-hidden="true"></div>
  <aside id="history-hud" class="history-hud" role="dialog" aria-modal="true" aria-labelledby="history-title" aria-hidden="true" inert>
    <div class="history-hud-grid" aria-hidden="true"></div>
    <header class="history-header">
      <div><span>JARVIS // CONVERSATION LOG</span><h2 id="history-title">聊天历史</h2></div>
      <i><span></span>LIVE</i>
      <button id="history-close" aria-label="关闭对话记录" title="关闭">×</button>
    </header>
    <div id="history-scroll" class="history-scroll" role="log" aria-live="polite" aria-relevant="additions text" tabindex="0">
      <div id="history-list" class="history-list"></div>
      <p id="history-empty" class="history-empty">尚未建立会话记录<br><span>AWAITING VOICE OR TEXT INPUT</span></p>
    </div>
    <button id="history-jump" class="history-jump" hidden><span id="history-jump-copy">查看最新消息</span><b>↓</b></button>
    <footer class="history-footer"><span id="history-follow-state">AUTO FOLLOW</span><i></i><span>SCROLL // REVIEW</span></footer>
  </aside>
  <footer class="controls">
    <button id="mic" class="control mic"><span aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="8.25" y="3" width="7.5" height="11.5" rx="3.75"></rect><path d="M5.5 11.25v.75a6.5 6.5 0 0 0 13 0v-.75M12 18.5V22M8.75 22h6.5"></path></svg></span><b>CODEX VOICE</b><small>V3 WEBRTC · DIRECT</small></button>
    <form id="command-form" class="command"><input id="command-input" aria-label="文字指令" placeholder="Voice 不可用时，发送本地 Codex 文字任务…" autocomplete="off"><button>EXECUTE</button></form>
    <button id="stop" class="control stop"><span aria-hidden="true"><svg viewBox="0 0 24 24"><rect class="stop-mark" x="6.5" y="6.5" width="11" height="11" rx="1.8"></rect></svg></span><b>STOP</b><small>INTERRUPT ALL</small></button>
  </footer>
  <div id="degraded-banner" class="degraded-banner" hidden><b>JARVIS NEEDS PERMISSION</b><span id="degraded-copy">首次使用请允许麦克风和语音识别。</span></div>
  <dialog id="approval"><h2>高风险操作确认</h2><p id="approval-copy">Codex 请求执行需要确认的动作。</p><div><button id="deny">拒绝</button><button id="approve">允许一次</button></div></dialog>
  <dialog id="settings-dialog" class="settings-dialog">
    <header class="settings-header">
      <div><span>JARVIS // CORE CONFIGURATION</span><h2>系统设置</h2></div>
      <small>唤醒词：嗨 Jarvis / Hey Jarvis</small>
    </header>
    <div id="settings-body" class="settings-body">
      <dl class="settings-status">
        <div><dt>唤醒监听</dt><dd id="wake-auth">检测中</dd></div>
        <div><dt>语音核心</dt><dd id="voice-auth">检测中</dd></div>
        <div><dt>权限模式</dt><dd id="permission-mode-label">—</dd></div>
        <div><dt>当前线程</dt><dd id="thread-id">—</dd></div>
        <div class="wide"><dt>工作目录</dt><dd id="workspace">—</dd></div>
      </dl>
      <section class="settings-section">
        <header><b>WORKSPACE</b><span>重启后生效</span></header>
        <label class="workspace-setting">工作目录<input id="workspace-setting" autocomplete="off" spellcheck="false"></label>
      </section>
      <fieldset class="permission-setting">
        <legend>Codex 操作权限</legend>
        <label><input type="radio" name="permission-mode" value="safe"><span><b>安全模式</b><small>越界或高风险操作时询问</small></span></label>
        <label class="recommended"><input type="radio" name="permission-mode" value="auto"><span><b>自动办公</b><small>当前目录内自主执行，越界直接阻止</small></span><em>推荐</em></label>
        <label class="danger"><input type="radio" name="permission-mode" value="full"><span><b>完全访问</b><small>本次运行不限制目录且不询问</small></span></label>
      </fieldset>
      <label class="autostart-setting"><input type="checkbox" id="autostart-setting"><span><b>登录后自动启动</b><small>保持关闭即可仅手动唤醒</small></span></label>
      <p class="settings-note">工作目录修改后重启生效；完全访问在重启后回落为自动办公。新开线程会结束当前任务，原线程仍保留在 Codex 历史记录中。</p>
    </div>
    <footer class="settings-actions"><button id="new-thread" class="new-thread">＋ 新开线程</button><span></span><button id="close-settings">取消</button><button id="save-settings" class="primary">保存设置</button></footer>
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
const characterRig = $<HTMLElement>(".character-rig");
const hoverControls = $<HTMLElement>(".controls");
const settingsButton = $<HTMLButtonElement>("#settings");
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
let characterActionTimer: number | undefined;
let quitArmed = false;
let quitArmTimer: number | undefined;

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
const LYRIC_MAX_LINES = 5;
const HISTORY_MAX_ENTRIES = 160;
let liveLyric: HTMLElement | null = null;
let liveHistoryEntry: HTMLElement | null = null;
let historyPinnedToBottom = true;
let unseenHistoryEntries = 0;

const historyRoleLabels: Record<LyricRole, string> = {
  user: "YOU",
  jarvis: "JARVIS",
  system: "SYSTEM",
};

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
    hasUnseen ? `查看完整聊天记录，${count} 条新消息` : "查看完整聊天记录",
  );
  historyJump.hidden = !hasUnseen || !historyIsOpen();
  historyJumpCopy.textContent = `${count} 条新消息`;
  historyFollowState.textContent = historyPinnedToBottom ? "AUTO FOLLOW" : "POSITION HELD";
}

function scrollToHistoryEnd(behavior: ScrollBehavior = "auto", force = false) {
  if (!force && (!historyPinnedToBottom || !historyIsOpen())) return;
  requestAnimationFrame(() => {
    historyScroll.scrollTo({ top: historyScroll.scrollHeight, behavior });
  });
}

function settleLiveHistory() {
  if (!liveHistoryEntry) return;
  delete liveHistoryEntry.dataset.live;
  liveHistoryEntry = null;
}

function appendHistoryEntry(role: LyricRole, text: string, live = false) {
  const trimmed = text.trim();
  if (!trimmed) return;
  settleLiveHistory();
  historyEmpty.hidden = true;
  const entry = document.createElement("article");
  entry.className = "history-entry";
  entry.dataset.role = role;
  if (live) entry.dataset.live = "true";

  const meta = document.createElement("header");
  const label = document.createElement("b");
  label.textContent = historyRoleLabels[role];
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
  liveHistoryEntry = live ? entry : null;

  if (historyIsOpen() && historyPinnedToBottom) {
    scrollToHistoryEnd("smooth");
  } else {
    unseenHistoryEntries += 1;
    updateHistoryIndicators();
  }
}

function updateLiveHistory(role: LyricRole, text: string) {
  const trimmed = text.trim();
  if (!trimmed) return;
  if (liveHistoryEntry?.dataset.role !== role) {
    appendHistoryEntry(role, trimmed, true);
    return;
  }
  const body = liveHistoryEntry.querySelector("p");
  if (body) body.textContent = trimmed;
  scrollToHistoryEnd();
}

function finalizeLiveHistory(role: LyricRole, text: string) {
  const trimmed = text.trim();
  if (liveHistoryEntry?.dataset.role === role) {
    const body = liveHistoryEntry.querySelector("p");
    if (trimmed && body) body.textContent = trimmed;
    settleLiveHistory();
    scrollToHistoryEnd();
  } else if (trimmed) {
    appendHistoryEntry(role, trimmed);
  }
}

function clearConversationHistory() {
  liveLyric = null;
  liveHistoryEntry = null;
  historyPinnedToBottom = true;
  unseenHistoryEntries = 0;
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

function settleLiveLyric() {
  if (!liveLyric) return;
  liveLyric.classList.remove("live");
  liveLyric = null;
}

function syncLyricAges() {
  const lines = Array.from(lyricsElement.children) as HTMLElement[];
  while (lines.length > LYRIC_MAX_LINES) lines.shift()?.remove();
  const visibleLines = Array.from(lyricsElement.children) as HTMLElement[];
  const newestIndex = visibleLines.length - 1;
  for (const [index, line] of visibleLines.entries()) {
    line.dataset.age = String(newestIndex - index);
  }
}

function pushLyric(role: LyricRole, text: string, live = false) {
  const trimmed = text.trim();
  if (!trimmed) return;
  settleLiveLyric();
  const line = document.createElement("span");
  line.className = "lyric-line";
  line.dataset.role = role;
  line.dataset.age = "0";
  line.textContent = trimmed;
  if (live) line.classList.add("live");
  lyricsElement.append(line);
  liveLyric = live ? line : null;
  syncLyricAges();
  appendHistoryEntry(role, trimmed, live);
}

function updateLiveLyric(role: LyricRole, text: string) {
  const trimmed = text.trim();
  if (!trimmed) return;
  if (liveLyric?.dataset.role === role) liveLyric.textContent = trimmed;
  else {
    settleLiveLyric();
    const line = document.createElement("span");
    line.className = "lyric-line live";
    line.dataset.role = role;
    line.dataset.age = "0";
    line.textContent = trimmed;
    lyricsElement.append(line);
    liveLyric = line;
  }
  syncLyricAges();
  updateLiveHistory(role, trimmed);
}

function finalizeLiveLyric(role: LyricRole, text: string) {
  const trimmed = text.trim();
  if (liveLyric?.dataset.role === role) {
    if (trimmed) liveLyric.textContent = trimmed;
    settleLiveLyric();
  } else if (trimmed) {
    settleLiveLyric();
    const line = document.createElement("span");
    line.className = "lyric-line";
    line.dataset.role = role;
    line.dataset.age = "0";
    line.textContent = trimmed;
    lyricsElement.append(line);
  }
  syncLyricAges();
  finalizeLiveHistory(role, trimmed);
}

function dropLiveCaret() {
  settleLiveLyric();
  settleLiveHistory();
}

function finalizeAgentLyric(text: string) {
  const trimmed = text.trim();
  if (!trimmed || trimmed === finalizedAgentMessage) return;
  finalizedAgentMessage = trimmed;
  finalizeLiveLyric("jarvis", trimmed);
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

for (const area of [characterRig, hoverControls, settingsButton, windowControls]) {
  area.addEventListener("pointerenter", revealControls);
  area.addEventListener("pointerleave", scheduleControlsHide);
}
shell.addEventListener("focusin", (event) => {
  if (event.target instanceof Element && (hoverControls.contains(event.target) || settingsButton.contains(event.target))) revealControls();
});
shell.addEventListener("focusout", scheduleControlsHide);

type ApprovalRequest = { id: number | string; method: string };
const approvalQueue: ApprovalRequest[] = [];
function presentNextApproval() {
  if (approval.open || approvalQueue.length === 0) return;
  $("#approval-copy").textContent = `Codex 请求：${approvalQueue[0].method}`;
  approval.showModal();
}
const copy: Record<Mode, [string, string]> = {
  booting: ["INITIALIZING", "SYSTEM BOOT"], ready: ["READY", "CODEX VOICE STANDBY"],
  "voice-starting": ["VOICE LINKING", "OPENING CODEX VOICE"], listening: ["LISTENING", "OFFICIAL VOICE ONLINE"],
  working: ["CODEX WORKING", "TASK EXECUTION"], speaking: ["JARVIS SPEAKING", "VOICE OUTPUT"],
  degraded: ["PERMISSION NEEDED", "WAKE SYSTEM OFFLINE"], stopped: ["INTERRUPTED", "ALL SYSTEMS HALTED"],
};

function setMode(mode: Mode) {
  state.mode = mode; shell.setAttribute("data-mode", mode);
  $("#mode-label").textContent = copy[mode][0]; $("#identity-state").textContent = copy[mode][1];
  if (mode === "voice-starting") {
    shell.classList.remove("is-forming");
    void shell.clientWidth;
    shell.classList.add("is-forming");
    startParticleFormation();
  }
}
function setWorker(role: string, label: string, active = true) {
  const card = document.querySelector<HTMLElement>(`.worker[data-role="${role}"]`);
  if (!card) return;
  card.classList.toggle("active", active); card.querySelector("small")!.textContent = label;
}
function roleOf(params: any) {
  const text = JSON.stringify(params ?? {}).toLowerCase();
  return text.includes("research") ? "researcher" : text.includes("review") ? "reviewer" :
    text.includes("developer") || text.includes("commandexecution") || text.includes("filechange") ? "developer" : "orchestrator";
}
const waveCanvas = $("#wave") as HTMLCanvasElement;
// The avatar surface keeps the wave canvas hidden; only the level decay in
// this loop matters there, so skip drawing into the invisible canvas.
const waveCanvasVisible = waveCanvas.offsetParent !== null;
function drawWave() {
  if (waveCanvasVisible) {
    const context = waveCanvas.getContext("2d")!;
    context.clearRect(0, 0, waveCanvas.width, waveCanvas.height);
    const time = performance.now() / 370, amplitude = 5 + state.level * 42 + (state.mode === "speaking" ? 22 : 0);
    context.beginPath();
    for (let x = 0; x <= waveCanvas.width; x += 3) {
      const y = waveCanvas.height / 2 + (Math.sin(x * .085 + time * 2.2) + Math.sin(x * .031 - time) * .55) * amplitude * Math.sin(x / waveCanvas.width * Math.PI) * .48;
      x ? context.lineTo(x, y) : context.moveTo(x, y);
    }
    context.strokeStyle = state.mode === "working" ? "#ff9d2e" : state.mode === "stopped" ? "#ff3d33" : "#22c7ff";
    context.shadowColor = context.strokeStyle; context.shadowBlur = 15; context.lineWidth = 2; context.stroke();
  }
  state.level *= .9; requestAnimationFrame(drawWave);
}
drawWave();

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
  if (!characterImage.naturalWidth) return;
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

function drawParticleField(now: number) {
  particleContext.clearRect(0, 0, particleCanvas.width, particleCanvas.height);
  if (visualParticles.length) {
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
          // Radial pulse: particles breathe outward with the voice energy.
          const deltaX = x - center.x, deltaY = y - center.y;
          const distance = Math.max(1, Math.hypot(deltaX, deltaY));
          const push = state.level * 30 * (.6 + .4 * Math.sin(now / 300 + particle.phase));
          x += deltaX / distance * push;
          y += deltaY / distance * push;
        } else if (state.mode === "listening" || state.mode === "working") {
          // Slow orbit around the character; faster when Codex is working.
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
new ResizeObserver(() => {
  // Re-sampling the character into particles scans the full window canvas;
  // debounce so a live resize does not do it every frame.
  if (particleResizeTimer !== undefined) window.clearTimeout(particleResizeTimer);
  particleResizeTimer = window.setTimeout(() => prepareVisualParticles(), 180);
}).observe(shell);
requestAnimationFrame(drawParticleField);

const analyserSamples = new WeakMap<AnalyserNode, Uint8Array<ArrayBuffer>>();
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

function updateAudioMeters() {
  if (!currentWindow) {
    const time = performance.now();
    state.level = state.mode === "speaking"
      ? .52 + Math.sin(time / 125) * .16
      : state.mode === "working"
        ? .2 + Math.sin(time / 310) * .08
        : state.mode === "listening"
          ? .08 + Math.sin(time / 430) * .035
          : 0;
    shell.style.setProperty("--voice-pulse", String(1 + state.level * .05));
    shell.style.setProperty("--voice-glow", String(.45 + state.level * .55));
    requestAnimationFrame(updateAudioMeters);
    return;
  }
  const micLevel = analyserLevel(microphoneAnalyser);
  const speakerLevel = analyserLevel(remoteAnalyser);
  state.level = Math.max(state.level, micLevel, speakerLevel);
  shell.style.setProperty("--voice-pulse", String(1 + state.level * .05));
  shell.style.setProperty("--voice-glow", String(.45 + state.level * .55));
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
  $("#voice-auth").textContent = info.codexConnected
    ? `${info.protocol} · ${info.voiceActive ? "connected" : info.phase}`
    : `${info.protocol} · standby`;
  if (info.threadId) {
    state.session = { threadId: info.threadId, cwd: workspace };
    $("#thread-id").textContent = info.threadId;
    localStorage.setItem(`${THREAD_KEY_PREFIX}${workspace}`, info.threadId);
  }
}

function failAgentTurn(detail: string) {
  state.agentWorking = false;
  triggerCharacterAction("error");
  setMode("degraded");
  banner.hidden = false;
  $("#degraded-copy").textContent = detail;
  response.textContent = detail;
  dropLiveCaret();
  pushLyric("system", detail);
  setWorker("orchestrator", "Error", false);
  for (const role of ["developer", "researcher", "reviewer"]) {
    setWorker(role, "Standby", false);
  }
}

async function handle(message: Message) {
  if (message.id !== undefined && message.method) {
    triggerCharacterAction("approval", 1800);
    approvalQueue.push({ id: message.id, method: String(message.method) });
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
      response.textContent = `Codex Voice SDP 连接失败：${String(error)}`;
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
    setWorker("orchestrator", "Official Voice online");
    response.textContent = "Codex 官方 Voice 已上线。你现在可以直接和 Jarvis 对话。";
    pushLyric("system", "Codex Voice 已上线，直接对话");
  } else if (method === "thread/realtime/transcript/delta") {
    const delta = typeof params?.delta === "string" ? params.delta : "";
    if (params?.role === "assistant") {
      assistantTranscriptBuffer += delta;
      response.textContent = assistantTranscriptBuffer;
      updateLiveLyric("jarvis", assistantTranscriptBuffer);
      if (!state.agentWorking) setMode("speaking");
    } else {
      userTranscriptBuffer += delta;
      transcript.textContent = userTranscriptBuffer;
      updateLiveLyric("user", userTranscriptBuffer);
      if (!state.agentWorking) setMode("listening");
    }
  } else if (method === "thread/realtime/transcript/done") {
    const text = typeof params?.text === "string" ? params.text.trim() : "";
    if (params?.role === "assistant") {
      if (text) response.textContent = text;
      finalizeLiveLyric("jarvis", text || assistantTranscriptBuffer);
      assistantTranscriptBuffer = "";
      if (!state.agentWorking) setMode("listening");
    } else {
      if (text) transcript.textContent = text;
      finalizeLiveLyric("user", text || userTranscriptBuffer);
      userTranscriptBuffer = "";
      if (text) triggerCharacterAction("acknowledge");
    }
  } else if (method === "thread/realtime/itemAdded") {
    const itemType = String(params?.item?.type ?? "");
    if (itemType.includes("handoff") || itemType.includes("delegation")) {
      setMode("working");
      setWorker("orchestrator", "Delegating to Codex");
    }
  } else if (method === "error") {
    const detail = params?.error?.message ?? params?.message ?? "Codex task failed";
    if (params?.willRetry === true) {
      response.textContent = `Codex 暂时出错，正在重试：${detail}`;
      setMode("working");
      setWorker("orchestrator", "Retrying");
    } else {
      failAgentTurn(detail);
    }
  } else if (method === "thread/realtime/error") {
    const detail = params?.message ?? "Codex Voice realtime error";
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
      response.textContent = "Codex Voice 已结束。再次说“嗨 Jarvis”即可唤醒。";
      dropLiveCaret();
      pushLyric("system", "Voice 已结束，说“嗨 Jarvis”再次唤醒");
      await armWakeListener();
    }
  } else if (method === "turn/started") {
    if (state.manualStop) return;
    agentMessageBuffer = "";
    finalizedAgentMessage = "";
    state.agentWorking = true;
    setMode("working"); setWorker("orchestrator", "Codex working");
  } else if (method === "item/agentMessage/delta") {
    const delta = typeof params?.delta === "string" ? params.delta : "";
    agentMessageBuffer += delta;
    if (agentMessageBuffer) response.textContent = agentMessageBuffer;
    if (agentMessageBuffer) updateLiveLyric("jarvis", agentMessageBuffer);
  } else if (method === "turn/completed") {
    if (params?.turn?.status === "failed") {
      failAgentTurn(params.turn.error?.message ?? "Codex task failed");
      return;
    }
    state.agentWorking = false;
    finalizeAgentLyric(agentMessageBuffer);
    agentMessageBuffer = "";
    dropLiveCaret();
    if (!state.manualStop) triggerCharacterAction("complete", 1400);
    setMode(state.manualStop ? "stopped" : state.directVoice?.voiceActive ? "listening" : "ready");
    setWorker("orchestrator", state.manualStop ? "Interrupted" : "Ready", !state.manualStop);
    for (const role of ["developer", "researcher", "reviewer"]) {
      setWorker(role, state.manualStop ? "Interrupted" : "Standby", false);
    }
  } else if (method === "item/started") {
    if (!state.manualStop) setWorker(roleOf(params), "Working");
  }
  else if (method === "item/completed") {
    setWorker(roleOf(params), "Complete", false);
    if (params?.item?.type === "agentMessage") {
      const text = typeof params.item.text === "string" ? params.item.text : agentMessageBuffer;
      if (text) response.textContent = text;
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
  analyser.fftSize = 512;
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
      response.textContent = `正在等待系统释放麦克风… ${attempt}/${attempts - 1}`;
      await sleep(700);
    }
  }
  throw new Error("麦克风初始化失败");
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
  response.textContent = "正在建立 Codex 官方 Voice V3 WebRTC 会话…";
  try {
    const microphoneAuthorization = await invoke<string>("request_microphone_permission");
    if (microphoneAuthorization !== "authorized") {
      throw new Error("请在系统设置 → 隐私与安全性 → 麦克风中允许 Jarvis Codex。");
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
    if (!track) throw new Error("未找到麦克风音轨");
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
        setMode("degraded");
        response.textContent = "Codex Voice WebRTC 连接失败。";
      }
    };
    const offer = await connection.createOffer();
    await connection.setLocalDescription(offer);
    await waitForIceGathering(connection);
    const sdp = connection.localDescription?.sdp;
    if (!sdp) throw new Error("WebRTC 未生成 SDP offer");

    const info = await invoke<DirectVoice>("start_codex_voice", {
      cwd: workspace,
      threadId: savedThreadId(),
      permissionMode,
      sdp,
      voice: "cove",
    });
    updateVoiceInfo(info);
  } catch (error) {
    cleanupPeer();
    recoverableColdStartError = coldStart && isNotAllowedError(error);
    setMode("degraded");
    banner.hidden = false;
    $("#degraded-copy").textContent = String(error);
    response.textContent = String(error);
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

if (currentWindow) {
  await listen<Message>("codex-event", ({ payload }) => void handle(payload));
  await listen("jarvis-tray-wake", () => void startDirectVoice());
  await listen("jarvis-tray-stop", () => void stopAllActivity());
  await listen("jarvis-tray-settings", () => void openSettings());
  await listen<WakeStatus>("jarvis-wake-status", ({ payload }) => {
    state.wake = payload;
    $("#wake-auth").textContent = payload.ready
      ? "Local listener ready"
      : payload.authorization === "authorized"
        ? "Waiting to re-arm"
        : payload.authorization;
    if (payload.ready) {
      if (recoverableColdStartError && state.mode === "degraded") {
        recoverableColdStartError = false;
        banner.hidden = true;
        setMode("ready");
      }
      if (state.mode === "ready") {
        response.textContent = "我在。直接说“嗨 Jarvis”。";
        setWorker("orchestrator", "Wake word armed");
      }
    }
  });
  await listen<WakeEvent>("jarvis-wake", ({ payload }) => {
    transcript.textContent = "“嗨，Jarvis”";
    state.manualStop = false;
    if (!payload.ok) {
      setMode("degraded");
      banner.hidden = false;
      $("#degraded-copy").textContent = payload.error ?? "无法打开官方 Codex Voice。";
      response.textContent = payload.error ?? "无法打开官方 Codex Voice。";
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
  transcript.textContent = text;
  dropLiveCaret();
  pushLyric("user", text);
  input.value = "";
  if (!currentWindow) {
    response.textContent = "视觉预览：文字任务已切换为 Codex 工作态。";
    setMode("working");
    return;
  }
  if (state.directVoice?.voiceActive) {
    response.textContent = "已将文字作为用户话语注入当前 Codex Voice 会话。";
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
      $("#thread-id").textContent = state.session.threadId;
      $("#workspace").textContent = state.session.cwd;
    }
    setMode("working");
    await invoke("send_text", { text });
  } catch (error) {
    failAgentTurn(String(error));
  }
});
mic.addEventListener("click", () => {
  if (state.directVoice?.voiceActive || peer) void stopDirectVoice();
  else void startDirectVoice();
});
async function stopAllActivity() {
  triggerCharacterAction("error", 700);
  state.manualStop = true; setMode("stopped");
  state.agentWorking = false;
  for (const role of ["orchestrator", "developer", "researcher", "reviewer"]) setWorker(role, "Interrupted", false);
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
  $("#permission-mode-label").textContent = permissionLabels[permissionMode];
}

async function openSettings() {
  if (historyIsOpen()) setHistoryOpen(false, false);
  syncPermissionControls();
  if (currentWindow) {
    try { ($("#autostart-setting") as HTMLInputElement).checked = await invoke<boolean>("autostart_enabled"); }
    catch { /* autostart plugin unavailable */ }
  }
  if (!settings.open) settings.showModal();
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
  quitButton.title = "退出 Jarvis";
  scheduleControlsHide();
}
quitButton.addEventListener("click", async () => {
  if (!currentWindow) return;
  if (!quitArmed) {
    quitArmed = true;
    revealControls();
    quitButton.classList.add("arming");
    quitButton.textContent = "确认";
    quitButton.title = "再次点击确认退出 Jarvis";
    quitArmTimer = window.setTimeout(disarmQuit, 2600);
    return;
  }
  window.clearTimeout(quitArmTimer);
  quitArmed = false;
  quitButton.disabled = true;
  response.textContent = "正在关闭 Jarvis…";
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
  if (!target?.closest(".window-drag-handle, .character-rig")) return;
  event.preventDefault();
  void currentWindow.startDragging();
});
$("#close-settings").addEventListener("click", () => settings.close());
$("#new-thread").addEventListener("click", async () => {
  const button = $("#new-thread") as HTMLButtonElement;
  button.disabled = true;
  state.manualStop = true;
  settings.close();
  response.textContent = "正在结束当前任务并创建新的 Codex thread…";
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
    $("#thread-id").textContent = freshSession.threadId;
    $("#workspace").textContent = freshSession.cwd;
    userTranscriptBuffer = "";
    assistantTranscriptBuffer = "";
    agentMessageBuffer = "";
    finalizedAgentMessage = "";
    clearConversationHistory();
    transcript.textContent = "“新开线程”";
    response.textContent = "新的 Codex thread 已创建。下一次唤醒和文字任务都会进入这个线程。";
    pushLyric("system", "新线程已创建");
    setMode("ready");
    setWorker("orchestrator", "Fresh thread ready");
  } catch (error) {
    try { await invoke("shutdown"); } catch { /* already stopped */ }
    state.session = null;
    state.directVoice = null;
    setMode("degraded");
    response.textContent = `新建线程失败，原线程仍可续接：${String(error)}`;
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
  if (nextWorkspace !== workspace) {
    localStorage.setItem(WORKSPACE_KEY, nextWorkspace);
    response.textContent = "工作目录已保存，重启 Jarvis 后生效。";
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
    response.textContent = `权限已切换为“${permissionLabels[permissionMode]}”，下一次任务将续接当前 Codex thread。`;
    await armWakeListener();
  }
  if (currentWindow) {
    const autostartChecked = ($("#autostart-setting") as HTMLInputElement).checked;
    try {
      await invoke("set_autostart", { enabled: autostartChecked });
      localStorage.setItem(AUTOSTART_KEY, autostartChecked ? "on" : "off");
    } catch (error) {
      response.textContent = `自启动设置失败：${String(error)}`;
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

if (currentWindow) {
  try {
    workspace = localStorage.getItem(WORKSPACE_KEY)
      ?? await invoke<string>("default_workspace");
    localStorage.setItem(WORKSPACE_KEY, workspace);
    $("#thread-id").textContent = "Not started";
    $("#workspace").textContent = workspace;
    ($("#workspace-setting") as HTMLInputElement).value = workspace;
    syncPermissionControls();
    setWorker("orchestrator", "Wake word starting");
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
        $("#degraded-copy").textContent =
          "请在系统设置 → 隐私与安全性 → 麦克风中允许 Jarvis Codex。";
      }
    }
    updateVoiceInfo(await invoke<DirectVoice>("direct_voice_status"));
    // A cold wake must release the freshly spawned listener before WebRTC
    // grabs the microphone, so consume it before arming a new one.
    if (await invoke<boolean>("consume_cold_wake")) {
      transcript.textContent = "“嗨，Jarvis”";
    } else {
      await armWakeListener();
    }
  } catch (error) { setMode("stopped"); response.textContent = `启动失败：${String(error)}`; }
} else {
  workspace = "Visual preview · native systems disconnected";
  $("#thread-id").textContent = "Preview only";
  $("#workspace").textContent = workspace;
  ($("#workspace-setting") as HTMLInputElement).value = workspace;
  $("#wake-auth").textContent = "Preview · not connected";
  $("#voice-auth").textContent = "Preview · not connected";
  transcript.textContent = visualPreviewMode === "stopped" ? "“停下”" : "“嗨，Jarvis”";
  response.textContent = visualPreviewMode === "voice-starting"
    ? "正在从粒子中重构 Jarvis 核心…"
    : visualPreviewMode === "working"
      ? "Codex 正在执行任务，装甲能量切换为工作态。"
      : visualPreviewMode === "speaking"
        ? "语音输出正在驱动角色光效与声波。"
        : visualPreviewMode === "stopped"
          ? "所有任务已中断，等待下一次唤醒。"
          : "Jarvis 视觉系统预览就绪。";
  setMode(visualPreviewMode);
  if (["acknowledge", "approval", "complete", "error"].includes(previewActionValue ?? "")) {
    window.setTimeout(() => triggerCharacterAction(previewActionValue as CharacterAction, 1800), 180);
  }
  setWorker("orchestrator", visualPreviewMode === "working" ? "Codex working" : "Visual preview");
  if (visualPreviewMode === "working") {
    setWorker("developer", "Working");
  }
  if (["listening", "speaking", "working"].includes(visualPreviewMode)) {
    const previewConversation: Array<[LyricRole, string]> = [
      ["user", "帮我看看 src 目录最近改了什么"],
      ["jarvis", "收到。我会检查当前工作树，并按影响范围整理最近的界面变化。"],
      ["system", "CODEX THREAD CONNECTED // LOCAL WORKSPACE"],
      ["jarvis", "已经确认窗口控制、托盘交互和角色动画都在同一个视觉运行时中。"],
      ["user", "当前应用不要设置开机启动，我手动唤醒。"],
      ["jarvis", "已切换为手动启动策略，旧版本遗留的登录启动状态也会在升级后关闭。"],
      ["user", "状态栏图标也简洁一点。"],
      ["jarvis", "状态栏已使用可自动适配明暗模式的单色 J 图标。"],
      ["user", "现在把聊天记录做成可以滚动查看的透明现实屏。"],
      ["jarvis", visualPreviewMode === "working"
        ? "正在同步完整会话流，并构建可展开的半透明 HUD 历史界面…"
        : "会话 HUD 已连接；你可以滚动查看，同时最新消息会继续动态更新。"],
    ];
    for (const [role, text] of previewConversation) pushLyric(role, text);
    if (visualPreviewMode === "speaking") pushLyric("system", "Codex Voice 已上线，直接对话");
  }
  if (previewParams.get("history") === "1") setHistoryOpen(true, false);
  if (previewParams.get("settings") === "1") void openSettings();
}

async function armWakeListener() {
  try {
    state.wake = await invoke<WakeStatus>("arm_wake_listener");
    $("#wake-auth").textContent = state.wake.ready ? "Local listener ready" : state.wake.authorization;
    if (["denied", "restricted"].includes(state.wake.authorization)) {
      setMode("degraded");
      banner.hidden = false;
      $("#degraded-copy").textContent = "请在系统设置 → 隐私与安全性中允许麦克风和语音识别。";
    }
  } catch (error) {
    $("#wake-auth").textContent = String(error);
  }
}
