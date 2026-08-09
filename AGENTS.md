# Jarvis Codex Project Instructions

## macOS Local Signing
- For local builds of `com.bigguan.jarvis-codex` on this Mac, always use the login-keychain identity `Jarvis Codex Local Development` (SHA-1 `B4035AE98DA51B2F173CF52BAACC758E5B35DF63`).
- Build with `APPLE_SIGNING_IDENTITY=B4035AE98DA51B2F173CF52BAACC758E5B35DF63 npm run build`.
- Run build-related checks with `APPLE_SIGNING_IDENTITY=B4035AE98DA51B2F173CF52BAACC758E5B35DF63 npm run check` so `wake:build` uses the same identity.
- Before signing, verify the identity with `security find-identity -v -p codesigning`. If it is unavailable, stop and report the missing identity; do not silently fall back to ad-hoc signing (`-`).
- Stable certificate-based signing preserves the designated requirement across rebuilds and avoids invalidating macOS TCC access used by Codex child processes. Ad-hoc signing changes the code identity after rebuilds.
- This self-signed identity is for local development only. Do not export or commit its private key, and do not use it for public distribution or Apple notarization.
