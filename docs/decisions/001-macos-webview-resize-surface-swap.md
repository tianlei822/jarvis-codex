# ADR-001: Bridge macOS WebView resize with a native snapshot overlay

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

The original conceal-resize-paint-reveal implementation removed stale-image
artifacts, but its transparent native-window interval exposed the desktop. A
later DOM-clone handoff removed that gap only in WebKit's document model; the
clone was still part of the same WKWebView IOSurface and could itself appear as
stale content after the native frame changed.

## Decision

Treat scene resize as a renderer/native transaction with an independent visual
owner for the handoff:

1. After the source layout settles, the Rust host asks WKWebView
   `takeSnapshot(with:completionHandler:)` for an up-to-date `NSImage`.
2. The host displays that image in an independent borderless `NSWindow` at the
   original window's frame and level. Installing and ordering this native
   window completes before any frame mutation; the protocol does not depend on
   a renderer animation callback while the WebView is concealed.
3. With the snapshot overlay visible, the host makes the original `WKWebView`
   transparent while keeping its `NSWindow` visible, then updates origin and
   size together with one `setFrame:display:` call.
4. The renderer resolves and synchronously flushes the target layout. The host
   then requests a second WKWebView snapshot at the target viewport. Its
   completion callback is the post-resize render barrier; it remains reliable
   when an occluded WebView suspends `requestAnimationFrame`.
5. The target-snapshot callback restores the original WebView alpha to `1` and
   removes the source snapshot overlay in the same main-thread transaction. A
   1.2-second timeout restores the WebView and removes the overlay instead of
   leaving the application permanently transparent.

Two invariants govern the sequence:

- an old WKWebView IOSurface is never visible with the new native frame;
- the independent native snapshot owns the visible pixels while the original
  WKWebView is transparent and during its replacement paints, so there is no
  desktop-colored blank gap.

If WebKit cannot produce or install the source snapshot, the host refuses to
conceal or resize the original window. If the target snapshot callback fails
after the atomic resize, the bounded recovery restores the WebView and reports
the failed transition instead of leaving a permanent missing surface.

## Alternatives considered

### CSS-only avatar fade

Rejected. It reduced the artifact frequency but still allowed WindowServer to
display a stale IOSurface after the CSS transition completed.

### DOM clone inside the existing WebView

Rejected. A cloned element can preserve renderer continuity, but WindowServer
still receives it through the same WKWebView IOSurface whose stale size caused
the original artifact. It reproduced the old-image flash.

### Full-window black DOM cover

Rejected. WindowServer reused the covered old-size surface, turning the
artifact into a visible black rectangle.

### `setFrame:display:false`

Rejected. Suppressing AppKit display did not prevent reuse of the WebKit
surface and left a stale frame at the resize boundary.

### Force WKWebView layout and display

Rejected. Synchronous view layout/display calls do not synchronously commit
the GPU IOSurface consumed by WindowServer.

### Native conceal/reveal without a snapshot

Retained as the safety boundary but insufficient by itself. It prevents stale
content from appearing, yet the transparent interval exposes the desktop and
looks like a short stall.

## Consequences

- Scene resize has an explicit source-snapshot, conceal, atomic-resize,
  target-snapshot, reveal protocol. Concealment applies to the WebView rather
  than its containing window, but correctness does not assume that an occluded
  renderer continues delivering animation frames.
- The handoff adds one short-lived `NSWindow` and one software snapshot per
  scene resize. Jarvis uses DOM, CSS, images, and a 2D canvas; it does not rely
  on snapshot-hostile video or WebGL content.
- Changes to this sequence must retain the contract test in
  `tests/app-contract.test.mjs` and be checked with a screen-composited
  recording. A window-only recording can bypass native alpha composition and
  is insufficient for this bug.
- macOS builds require the WebKit snapshot bindings and the AppKit window,
  image, image-view, and view bindings.

## Verification

The source-snapshot bridge was exercised through repeated shrink and expand
cycles in a 10.0067-second screen-composited recording. It captured 577 actual
frames (about 57.7 FPS, with a 120 FPS nominal timebase). Raw-frame inspection
of both directions found no stale-size scene, duplicate Jarvis image, black
rectangle, or desktop-colored gap.

The later target-snapshot barrier was verified live in both directions after
an occluded transparent WebView exposed suspended animation-frame callbacks.
A new screen-composited recording for that revision has not yet been accepted.
Any change to the bridge must repeat the recording for both directions and
inspect every captured frame before compositor-level verification is complete.

## References

- [Apple: `WKWebView.takeSnapshot`](https://developer.apple.com/documentation/webkit/wkwebview/takesnapshot%28with%3Acompletionhandler%3A%29)
- [Apple: `WKSnapshotConfiguration`](https://developer.apple.com/documentation/webkit/wksnapshotconfiguration)
- [Apple: `NSWindow`](https://developer.apple.com/documentation/appkit/nswindow)
- [Apple: `NSImageView`](https://developer.apple.com/documentation/appkit/nsimageview)
