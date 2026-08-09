# ADR-001: Conceal the native window during macOS WebView resize

## Status

Accepted

## Date

2026-08-09

## Context

Jarvis switches between a `1100 × 760` full scene and a `550 × 380` compact
scene. On macOS, changing the `NSWindow` frame can briefly reuse the previous
WKWebView IOSurface while WindowServer commits the new surface. The stale
surface appeared as one-frame artifacts:

- a fragment of the full Jarvis scene at the right or lower-right when shrinking;
- a compact Jarvis image at the left when expanding; or
- an old-size black rectangle when a full-window DOM cover was used.

A CSS `transitionend` event proves only that WebKit completed the element
transition. It does not prove that WindowServer discarded the previous
IOSurface. Waiting for DOM opacity alone therefore cannot close this race.

## Decision

Treat scene resize as a two-phase renderer/native transaction:

1. The renderer fades `.avatar-window` to transparent.
2. The Rust host sets the native `NSWindow.alphaValue` to `0`.
3. The host updates origin and size together with one
   `setFrame:display:` call.
4. The renderer waits for two `requestAnimationFrame` callbacks, which allows
   one new-viewport paint to complete.
5. The renderer calls `finish_scene_window_resize`; the host restores the
   native window alpha to `1`.
6. The renderer removes the resize state and fades in the new scene.

The native alpha boundary is the important invariant: an old IOSurface must
never be visible while the window has its new frame.

## Alternatives considered

### CSS-only avatar fade

Rejected. It reduced the artifact frequency but still allowed WindowServer to
display a stale IOSurface after the CSS transition completed.

### Full-window black DOM cover

Rejected. WindowServer reused the covered old-size surface, turning the
artifact into a visible black rectangle.

### `setFrame:display:false`

Rejected. Suppressing AppKit display did not prevent reuse of the WebKit
surface and left a stale frame at the resize boundary.

### Force WKWebView layout and display

Rejected. Synchronous view layout/display calls do not synchronously commit
the GPU IOSurface consumed by WindowServer.

## Consequences

- Scene resize has an explicit native conceal/reveal protocol.
- The underlying desktop may be visible for the compositor swap interval;
  stale Jarvis content and old-size black rectangles are not.
- Changes to this sequence must retain the contract test in
  `tests/app-contract.test.mjs` and be checked with a screen-composited
  recording. A window-only recording can bypass native alpha composition and
  is insufficient for this bug.
- macOS builds require the `NSWindow` objc2-app-kit feature.

## Verification

The accepted implementation was verified with a roughly 57 FPS recording of
the final screen-composited region during shrink. Frame inspection showed the
old Jarvis surface fully absent during the native swap and no right-side or
lower-right fragment.
