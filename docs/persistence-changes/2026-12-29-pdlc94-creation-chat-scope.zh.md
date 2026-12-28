---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-29-pdlc94-creation-chat-scope

[English](2026-12-29-pdlc94-creation-chat-scope.md) | 中文

## 概述

在 Fleet 原始运行准入事件中持久化经认证的项目创建卡片范围。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

creationScope 是可选字段，已有的 Fleet 和其他记录仍有效。当前读取方验证原始部署身份和互斥权限；普通任务和研究范围保持一致。缺少 creationScope 的读取方不能激活项目创建工具，Fleet 调用方在提交新请求前要求运行时公布 creation_task_binding 能力。此范围不向通用 shell 开放 Tracker 凭据。

<a id="verification"></a>
## 验证

Vitest 定向测试 workflow-tools.spec.ts：2 个通过。resume.spec.ts 项目创建测试：1 个通过，29 个无关测试被过滤；覆盖无效和混合范围、认证准入、重放以及保留原始范围的重启。

<a id="dev-note"></a>
## 开发备注

无。
