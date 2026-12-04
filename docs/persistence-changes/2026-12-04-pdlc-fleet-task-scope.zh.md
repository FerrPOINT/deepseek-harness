---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-04-pdlc-fleet-task-scope

[English](2026-12-04-pdlc-fleet-task-scope.md) | 中文

## 概述

在已认证的 Fleet 运行记录中保留 Tracker 分配范围和 Workflow 任务键，并在 SDK 会话词汇中声明 Fleet 交互记录。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

没有任务范围的旧会话保留其事件，并且不授予任务工具权限。有范围的运行使用保存的分配；范围发生变化时拒绝重放。已发布的读取器可以读取原有提示元数据，但会在以写入方式重新打开会话前安全拒绝新的必需事件类型。上游已发布的事件词汇不包含分支中先前的实验性交互记录。检查时，现有 PDLC app-test 数据卷中没有持久化会话文件，因此本次发布无需转换该分支的交互记录。交接前重新确认此条件。

<a id="verification"></a>
## 验证

SDK 恢复测试检查重启后保留的任务范围、拒绝变更后的范围，以及恢复审批请求和决定而不重新执行已接收的轮次。

<a id="dev-note"></a>
## 开发备注

无。
