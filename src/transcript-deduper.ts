export type TranscriptRole = "user" | "jarvis" | "system";
export type TranscriptSource = "input" | "agent" | "realtime" | "system";

export type TranscriptEntry = {
  role: TranscriptRole;
  text: string;
  source: TranscriptSource;
};

type AcceptedTranscript = {
  role: TranscriptRole;
  text: string;
  source: TranscriptSource;
  acceptedAt: number;
  retransmitOnly: boolean;
};

const mirroredSources = new Set([
  "agent:realtime",
  "input:realtime",
  "realtime:agent",
  "realtime:input",
]);
const REALTIME_RETRANSMIT_WINDOW_MS = 4_000;

function normalizedTranscript(text: string) {
  return text.normalize("NFKC").trim().replace(/\s+/gu, " ");
}

export function shouldMirrorTranscriptToHistory(
  source: TranscriptSource,
  agentHistoryUsesRealtime: boolean,
) {
  return source !== "agent" || !agentHistoryUsesRealtime;
}

export function findTranscriptEntryToDiscard(
  entries: readonly TranscriptEntry[],
  role: TranscriptRole,
  text: string,
  source: TranscriptSource,
) {
  const normalized = normalizedTranscript(text);
  let matchingEntries = 0;
  let duplicateIndex = -1;

  for (const [index, entry] of entries.entries()) {
    if (entry.role !== role || normalizedTranscript(entry.text) !== normalized) continue;
    matchingEntries += 1;
    if (entry.source === source) duplicateIndex = index;
  }

  return matchingEntries > 1 ? duplicateIndex : -1;
}

export class TranscriptDeduper {
  private readonly accepted: AcceptedTranscript[] = [];
  private readonly echoWindowMs: number;

  constructor(echoWindowMs = 15_000) {
    this.echoWindowMs = echoWindowMs;
  }

  accept(
    role: TranscriptRole,
    text: string,
    source: TranscriptSource,
    acceptedAt = Date.now(),
  ) {
    const normalized = normalizedTranscript(text);
    if (!normalized || source === "system") return true;

    const oldestAcceptedAt = acceptedAt - this.echoWindowMs;
    while (this.accepted[0]?.acceptedAt < oldestAcceptedAt) this.accepted.shift();

    let mirroredIndex = -1;
    for (let index = this.accepted.length - 1; index >= 0; index -= 1) {
      const entry = this.accepted[index];
      if (
        !entry.retransmitOnly
        && entry.role === role
        && entry.text === normalized
        && mirroredSources.has(`${entry.source}:${source}`)
      ) {
        mirroredIndex = index;
        break;
      }
    }
    if (mirroredIndex >= 0) {
      this.accepted.splice(mirroredIndex, 1);
      this.accepted.push({
        role,
        text: normalized,
        source,
        acceptedAt,
        retransmitOnly: true,
      });
      return false;
    }

    const retransmitIndex = this.accepted.findIndex((entry) =>
      entry.role === role
      && entry.text === normalized
      && entry.source === source
      && (entry.retransmitOnly || source === "realtime")
      && acceptedAt - entry.acceptedAt <= REALTIME_RETRANSMIT_WINDOW_MS,
    );
    if (retransmitIndex >= 0) {
      const [retransmit] = this.accepted.splice(retransmitIndex, 1);
      // Move the marker to the end so timestamp-based pruning remains ordered.
      this.accepted.push({ ...retransmit, acceptedAt });
      return false;
    }

    this.accepted.push({
      role,
      text: normalized,
      source,
      acceptedAt,
      retransmitOnly: false,
    });
    return true;
  }

  clear() {
    this.accepted.length = 0;
  }
}
