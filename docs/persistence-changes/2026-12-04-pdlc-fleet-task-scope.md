---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-04-pdlc-fleet-task-scope

English | [中文](2026-12-04-pdlc-fleet-task-scope.zh.md)

## Summary

Retain the Tracker scope and Workflow key on the authenticated Fleet run admission. Declare Fleet interaction records in the SDK Session vocabulary.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-04-pdlc-fleet-task-scope
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-19-cua-input-notices"
    after: "2334bca897de70902bf662f8e24b0806974fb8a15a6bb1383894e8105fdebeb1"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-19-cua-input-notices"
    after: "eddb311e85d10b5c3b45c7cc0a7f0acfc7cdf3e17ab9b9914dd0496a8dd50471"
    decision: same-version
  - root: "event:fleet/interaction-closed"
    previous: null
    after: "eeb99093365eb11047febd1a4c9cc3ed881691d9329ac5910b70196a0d20adb5"
    decision: same-version
  - root: "event:fleet/interaction-requested"
    previous: null
    after: "4c6b100bf01132354f4dde98440b7b8039625b331f604a4cb49724bd4b23bf18"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-19-cua-input-notices"
    after: "766d8e8b0b2098b5ae5dc397224bef1abeef44a1e946d8f63c8298a5fe689c3f"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-19-cua-input-notices"
    after: "6911ff50fa48c98bc94667df5d45338e43cb747c0831b371b0ea203c9df67a9c"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Earlier sessions without a task scope preserve their events and supply no authority for task tools. A scoped run uses its retained assignment; replay rejects a changed scope. Released readers can read the original prompt metadata but safely refuse the new required event types before reopening a session for writes. The released upstream vocabulary lacks the fork's prior experimental interaction records. The existing PDLC app-test data volume contained no persisted Session artifacts when checked, so this release has no interaction records to convert from that fork. Confirm the precondition again before custody transfer.

<a id="verification"></a>
## Verification

The SDK resume suite checks the exact task scope after restart, changed-scope rejection, and restored approval request and decision without running the accepted turn again.

<a id="dev-note"></a>
## Dev Note

None.
