import assert from "node:assert/strict";
import test from "node:test";

import { TranscriptDeduper } from "../src/transcript-deduper.ts";

test("the same assistant text is accepted once across agent and realtime streams", () => {
  const deduper = new TranscriptDeduper();

  assert.equal(deduper.accept("jarvis", "Finished the task.", "agent", 1_000), true);
  assert.equal(deduper.accept("jarvis", "  Finished   the task.  ", "realtime", 2_000), false);
});

test("realtime input echoes do not duplicate a typed command", () => {
  const deduper = new TranscriptDeduper();

  assert.equal(deduper.accept("user", "Run the tests", "input", 1_000), true);
  assert.equal(deduper.accept("user", "Run the tests", "realtime", 1_500), false);
});

test("the same text remains valid as a later message from the same stream", () => {
  const deduper = new TranscriptDeduper();

  assert.equal(deduper.accept("user", "Yes", "realtime", 1_000), true);
  assert.equal(deduper.accept("user", "Yes", "realtime", 2_000), true);
  assert.equal(deduper.accept("system", "Ready", "system", 3_000), true);
  assert.equal(deduper.accept("system", "Ready", "system", 4_000), true);
});

test("different text and expired cross-stream text are not suppressed", () => {
  const deduper = new TranscriptDeduper(5_000);

  assert.equal(deduper.accept("jarvis", "First answer", "agent", 1_000), true);
  assert.equal(deduper.accept("jarvis", "Second answer", "realtime", 2_000), true);
  assert.equal(deduper.accept("jarvis", "First answer", "realtime", 7_000), true);
});
