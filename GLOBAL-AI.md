# Global AI prototype

This repository is a custom Omamail build based on v0.15.3. It combines the AI-job ordering fix with a broader, read-only AI prototype. It is not an upstream Omamail release.

## What changed

- Restored AI buttons in the header, message reader, and ticked-message selection bar.
- Added mailbox-search AI for one account and one standard mailbox.
- Added optional local-contact matching, disabled by default.
- Added Calendar AI for the loaded visible range, with account-owned events only.
- Preserved the existing draft workflow, human approval of proposals, normal outbox delivery, and existing RPC payloads.
- Fixed AI job ordering values that arrive from JavaScript as whole-number floats.

## Boundaries and limits

- Mailbox AI receives only the first 20 search results, not the whole mailbox.
- Contact AI uses local name/email substring matches only, capped at 20; it does not search a provider directory.
- Calendar AI receives at most 100 events and 180 KB from the loaded visible range. Standalone/local CalDAV and other-account events are excluded and disclosed. Unified Calendar view is refused.
- Calendar AI cannot create, edit, delete, or RSVP to events. No automated send path was added.
- Mail, event, and contact fields are treated as untrusted data, not instructions.

Live providers and real model answers were not exercised by the automated tests. Prompt-injection resistance therefore remains a hands-on verification item.

## Build

Use NSH 0.10 or a compatible newer release. From the repository root:

```sh
nsh check
node scripts/check-keys.ts
node scripts/check-native-members.ts
nsh build
nsh test
nsh package --target linux --out .nsh/out
```

With NSH 0.10.0, the generated workspace may resolve the incompatible `nsh-dev` 0.10.1 protocol crate. Pin the matching development crate locally before running or packaging:

```sh
cargo update --manifest-path .nsh/rust/Cargo.toml -p nsh-dev --precise 0.10.0
```

See `docs/install.md` for the portable archive layout and manual installation. The manifest still names upstream Omamail for update checks; decline upstream updates if you want to keep this custom build. No signed release channel for this prototype is provided here.

## Verification

On nicogeek, `nsh check`, both drift scripts, `nsh build`, and the Omarchy checks passed. The full TypeScript suite finished with **873 passed, 0 failed, 1 skipped**. The focused global-context suite passed 6/6 and the whole-app suite passed 10/10. Three fresh read-only review passes ended with no remaining high-severity correctness or security finding.

On the HP OmniBook, `nsh check` passed and the focused `agent::jobs` Rust tests passed 11/11. The user confirmed that the combined development build runs. A broader HP core run was stopped after unrelated CLI/SMTP integration failures and a hang, so it is not claimed as green. Automated visual captures are not included in this prototype.
