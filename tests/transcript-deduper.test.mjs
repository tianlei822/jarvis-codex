import assert from "node:assert/strict";
import test from "node:test";

import {
  TranscriptDeduper,
  findTranscriptEntryToDiscard,
  shouldMirrorTranscriptToHistory,
} from "../src/transcript-deduper.ts";

test("the same assistant text is accepted once across agent and realtime streams", () => {
  const deduper = new TranscriptDeduper();

  assert.equal(deduper.accept("jarvis", "Finished the task.", "agent", 1_000), true);
  assert.equal(deduper.accept("jarvis", "  Finished   the task.  ", "realtime", 2_000), false);
});

test("retransmissions stay suppressed after a cross-stream echo", () => {
  const deduper = new TranscriptDeduper();

  assert.equal(deduper.accept("jarvis", "Finished the task.", "agent", 1_000), true);
  assert.equal(deduper.accept("jarvis", "Finished the task.", "realtime", 2_000), false);
  assert.equal(deduper.accept("jarvis", "Finished the task.", "realtime", 2_500), false);
  assert.equal(deduper.accept("jarvis", "Finished the task.", "agent", 3_000), true);
  assert.equal(deduper.accept("jarvis", "Finished the task.", "realtime", 3_500), false);
  assert.equal(deduper.accept("jarvis", "Finished the task.", "realtime", 8_000), true);
});

test("realtime input echoes do not duplicate a typed command", () => {
  const deduper = new TranscriptDeduper();

  assert.equal(deduper.accept("user", "Run the tests", "input", 1_000), true);
  assert.equal(deduper.accept("user", "Run the tests", "realtime", 1_500), false);
});

test("back-to-back realtime transcript retransmissions are suppressed", () => {
  const deduper = new TranscriptDeduper();

  assert.equal(deduper.accept("user", "Yes", "realtime", 1_000), true);
  assert.equal(deduper.accept("user", "Yes", "realtime", 2_000), false);
  assert.equal(deduper.accept("user", "Yes", "realtime", 4_500), false);
  assert.equal(deduper.accept("user", "Yes", "realtime", 9_000), true);
});

test("system messages and later realtime repetitions remain valid", () => {
  const deduper = new TranscriptDeduper();

  assert.equal(deduper.accept("system", "Ready", "system", 1_000), true);
  assert.equal(deduper.accept("system", "Ready", "system", 2_000), true);
  assert.equal(deduper.accept("jarvis", "Still here.", "realtime", 3_000), true);
  assert.equal(deduper.accept("jarvis", "Still here.", "realtime", 8_000), true);
});

test("different text and expired cross-stream text are not suppressed", () => {
  const deduper = new TranscriptDeduper(5_000);

  assert.equal(deduper.accept("jarvis", "First answer", "agent", 1_000), true);
  assert.equal(deduper.accept("jarvis", "Second answer", "realtime", 2_000), true);
  assert.equal(deduper.accept("jarvis", "First answer", "realtime", 7_000), true);
});

test("a settled duplicate can be identified in the full history", () => {
  const entries = [
    { role: "jarvis", text: "Finished the task.", source: "agent" },
    { role: "jarvis", text: "  Finished   the task.  ", source: "realtime" },
  ];

  assert.equal(
    findTranscriptEntryToDiscard(entries, "jarvis", "Finished the task.", "realtime"),
    1,
  );
});

test("a single history entry shared by overlapping streams is preserved", () => {
  const entries = [
    { role: "jarvis", text: "Finished the task.", source: "realtime" },
  ];

  assert.equal(
    findTranscriptEntryToDiscard(entries, "jarvis", "Finished the task.", "realtime"),
    -1,
  );
});

test("Voice history uses realtime instead of the mirrored agent stream", () => {
  assert.equal(shouldMirrorTranscriptToHistory("agent", true), false);
  assert.equal(shouldMirrorTranscriptToHistory("realtime", true), true);
  assert.equal(shouldMirrorTranscriptToHistory("agent", false), true);
});
