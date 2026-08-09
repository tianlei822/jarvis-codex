export type TranscriptRole = "user" | "jarvis" | "system";
export type TranscriptSource = "input" | "agent" | "realtime" | "system";

type AcceptedTranscript = {
  role: TranscriptRole;
  text: string;
  source: TranscriptSource;
  acceptedAt: number;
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

    const duplicateIndex = this.accepted.findIndex((entry) =>
      entry.role === role
      && entry.text === normalized
      && (
        mirroredSources.has(`${entry.source}:${source}`)
        || (
          entry.source === "realtime"
          && source === "realtime"
          && acceptedAt - entry.acceptedAt <= REALTIME_RETRANSMIT_WINDOW_MS
        )
      ),
    );
    if (duplicateIndex >= 0) {
      if (this.accepted[duplicateIndex].source === source) {
        // Realtime can retransmit a completed transcript part more than once.
        // Extend the short suppression window across the repeated burst while
        // still allowing the same phrase as a later intentional utterance.
        this.accepted[duplicateIndex].acceptedAt = acceptedAt;
        return false;
      }
      // Consume the matched cross-stream echo without suppressing a later,
      // intentional repetition from either stream.
      this.accepted.splice(duplicateIndex, 1);
      return false;
    }

    this.accepted.push({ role, text: normalized, source, acceptedAt });
    return true;
  }

  clear() {
    this.accepted.length = 0;
  }
}
