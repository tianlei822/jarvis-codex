export type SpeechFrame = {
  level: number;
  low: number;
  mid: number;
  high: number;
  transient?: number;
};

export type JawPose = {
  open: number;
  wide: number;
  round: number;
};

export const CLOSED_JAW_POSE: JawPose = {
  open: 0,
  wide: 0,
  round: 0,
};

const clamp = (value: number) => Math.min(1, Math.max(0, value));

export function targetJawPose(frame: SpeechFrame): JawPose {
  const gate = clamp((frame.level - 0.025) / 0.5);
  if (gate === 0) return CLOSED_JAW_POSE;

  const low = clamp(frame.low);
  const mid = clamp(frame.mid);
  const high = clamp(frame.high);
  const total = Math.max(0.001, low + mid + high);
  const lowShare = low / total;
  const midShare = mid / total;
  const highShare = high / total;
  const vowel = clamp(
    (lowShare * 0.75 + midShare * 1.1 - highShare * 0.8) * 1.25,
  );
  const transient = clamp(frame.transient ?? 0);

  return {
    open: clamp(gate * (0.12 + vowel * 0.82 + transient * 0.22)),
    wide: clamp(gate * (highShare - midShare * 0.25) * 1.35),
    round: clamp(gate * (lowShare - highShare * 0.45) * 1.8),
  };
}

function smooth(
  current: number,
  target: number,
  elapsedMs: number,
  attackMs: number,
  releaseMs: number,
) {
  const timeConstant = target > current ? attackMs : releaseMs;
  const alpha = 1 - Math.exp(-Math.max(0, elapsedMs) / timeConstant);
  return current + (target - current) * alpha;
}

export function advanceJawPose(
  current: JawPose,
  target: JawPose,
  elapsedMs: number,
): JawPose {
  return {
    open: smooth(current.open, target.open, elapsedMs, 30, 90),
    wide: smooth(current.wide, target.wide, elapsedMs, 45, 75),
    round: smooth(current.round, target.round, elapsedMs, 45, 75),
  };
}
