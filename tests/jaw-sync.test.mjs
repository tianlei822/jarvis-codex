import assert from "node:assert/strict";
import test from "node:test";

import {
  CLOSED_JAW_POSE,
  advanceJawPose,
  targetJawPose,
} from "../src/jaw-sync.ts";

test("silence keeps the jaw closed", () => {
  assert.deepEqual(
    targetJawPose({ level: 0, low: 0, mid: 0, high: 0 }),
    CLOSED_JAW_POSE,
  );
});

test("vowels open and round the jaw more than sibilants", () => {
  const vowel = targetJawPose({ level: 0.7, low: 0.8, mid: 0.9, high: 0.15 });
  const sibilant = targetJawPose({ level: 0.7, low: 0.1, mid: 0.25, high: 0.95 });

  assert.ok(vowel.open > 0.65);
  assert.ok(vowel.open > sibilant.open);
  assert.ok(vowel.round > sibilant.round);
  assert.ok(sibilant.wide > vowel.wide);
});

test("a plosive transient produces a quick visible opening", () => {
  const steady = targetJawPose({ level: 0.35, low: 0.3, mid: 0.35, high: 0.2 });
  const plosive = targetJawPose({
    level: 0.35,
    low: 0.3,
    mid: 0.35,
    high: 0.2,
    transient: 0.9,
  });

  assert.ok(plosive.open > steady.open + 0.1);
});

test("jaw attacks faster than it releases", () => {
  const opened = advanceJawPose(
    CLOSED_JAW_POSE,
    { open: 1, wide: 0.4, round: 0.6 },
    16,
  );
  const released = advanceJawPose(
    { open: 1, wide: 0.4, round: 0.6 },
    CLOSED_JAW_POSE,
    16,
  );

  assert.ok(opened.open > 1 - released.open);
  assert.ok(opened.open > 0 && opened.open < 1);
  assert.ok(released.open > 0 && released.open < 1);
});
