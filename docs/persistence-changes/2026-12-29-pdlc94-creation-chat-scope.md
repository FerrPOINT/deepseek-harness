---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-29-pdlc94-creation-chat-scope

English | [中文](2026-12-29-pdlc94-creation-chat-scope.zh.md)

## Summary

Persists the authenticated Fleet Project Creation card scope in the original run admission.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-29-pdlc94-creation-chat-scope
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-04-pdlc-fleet-task-scope"
    after: "2839c1da250dbad0f6a274b4d5e5fb3e68c885618ce699bc3d68163fddf09de9"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-04-pdlc-fleet-task-scope"
    after: "8b5d4ab40b9fdc3927501a1fc6f93c7fa431ca92bd38a3b809c4549e1f5093af"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-04-pdlc-fleet-task-scope"
    after: "4d42a52b2db04128d6743bcea5ad629c1abc2fc1a43ed8fd1e8555b776400843"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-04-pdlc-fleet-task-scope"
    after: "bb2623e08aa9ed62af036c6009374e1fea269b4412291ffe4c5874565af9cfac"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Existing Fleet and non-Fleet records remain valid because creationScope is optional. Current readers validate the original deployment and mutually exclusive authority; ordinary task and research scopes remain unchanged. A reader without creationScope cannot activate the creation tool, and the Fleet caller requires its advertised creation_task_binding capability before submitting the new request. The scope never grants generic shell access to Tracker credentials.

<a id="verification"></a>
## Verification

Focused Vitest workflow-tools.spec.ts: 2 passed. resume.spec.ts creation test: 1 passed, 29 unrelated tests filtered; exercised invalid and combined scopes, authenticated acceptance, replay and restart with the original scope.

<a id="dev-note"></a>
## Dev Note

None.
