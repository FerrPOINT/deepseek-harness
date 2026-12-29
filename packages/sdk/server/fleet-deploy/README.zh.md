# 为 Fleet 部署 DSH

[English](README.md) | 中文

在此构建 DSH 镜像。在受管的 PDLC Kubernetes 安装中，Fleet 管理 agent（智能体）的 UUID、当前生效的修订版本以及启动和停止请求。Base 应用每一代部署及其私有配置、凭据、工作区和数据。按照 [Base Kubernetes 指南](https://github.com/FerrPOINT/services-base/blob/main/deploy/kubernetes/README.md) 配置和运行受管 agent。

## 镜像

托管 PDLC 发布使用共享 `pdlc-runtime` 分支上已审核的提交，为所有 DSH 角色构建同一镜像并记录其摘要。Fleet 和 Base 提供各角色现有的配置、凭据和授权工具。

在锁定的发布构建依赖已安装的 DSH 检出目录中，使用 Dockerfile 固定的 Node 运行时准备新的构建上下文。将记录的源码修订版本作为镜像构建参数。将已验收的 Linux AMD64 Base 构建中 `fleet-cli-validated` 目标的导出结果作为 `fleet-cli-source`。该目标提供 Tracker、Forge、Wiki 和 Workflow 二进制文件。DSH 镜像安装这些程序在 Debian 上的运行依赖，并安装 Tracker skill（技能）处理 JSON 所用的 `jq`。构建在禁用网络的条件下检查 CLI（命令行界面）可用性、Tracker 附件分页与任务分解，以及 Workflow 后台运行支持。将 CLI 产物的源码修订版本和摘要写入 DSH 构建凭据。[Base Fleet CLI 构建](https://github.com/FerrPOINT/services-base/blob/main/deploy/FLEET_HERMES.md)

通过摘要指定已验收的 Linux AMD64 Base 运行时，作为 `workspace-operator-runtime`。DSH 镜像复制已安装的工作区操作器，并在目标镜像中验证该文件可执行。将运行时摘要写入同一份构建凭据。

通过摘要指定已验收的 Fleet 打包镜像，作为 `research-cli-source`。该镜像提供读取和保存发现结果的 Fleet CLI。将此摘要与其他镜像输入一起记录。

准备好的 SDK、会话包和 JSONL 验证器使用构建提交中的同一份事件目录。从 PDLC-31 原始镜像移交给 Fleet 管理前，检查保留的 Session（会话）产物中是否含有先前的实验性 Fleet 交互记录。如有此类记录，须在审核转换方案后再移交。

~~~bash
packages/sdk/server/fleet-deploy/stage-image.sh /absolute/path/fleet-dsh-context
context=/absolute/path/fleet-dsh-context
docker buildx build --build-context fleet-cli-source=/absolute/path/fleet-cli-validated \
  --build-context "workspace-operator-runtime=docker-image://${PDLC_WORKSPACE_OPERATOR_RUNTIME:?}" \
  --build-context "research-cli-source=docker-image://${PDLC_RESEARCH_CLI_SOURCE:?}" \
  --build-arg SOURCE_REVISION="$(cat "$context/source-revision")" \
  --tag fleet-dsh:qualified "$context"
~~~

## 使用 Compose 独立检查镜像

Compose 配方在私有网络上启动 DSH HTTP 服务以检查镜像。在挂载的 `fleet.json` 中提供临时 agent 的 UUID 和配置。

~~~json
{
  "deploymentId": "12345678-0000-4000-8000-000000000001",
  "revision": "<64 lowercase hexadecimal digits>",
  "provider": "<configured DSH provider>",
  "model": "<configured DSH model>",
  "cwd": "/workspace",
  "patches": ["/etc/dsh/agent.patch.yml"],
  "port": 18433,
  "tokenFile": "/etc/dsh/fleet.token"
}
~~~

原生扩展直接从镜像加载。可写缓存已禁用，因此临时文件系统可以禁止执行文件。

配置目录以只读方式挂载。将 Bearer token 写入 `fleet.token`，格式为 `fcd_<agent UUID>.<random 43 to 128 character secret>`。请保护模型提供方的凭据文件。工作区与数据目录必须分开，且两者都必须允许 `DSH_UID_GID` 写入。

在 Compose 环境文件中设置 `DSH_IMAGE`、`DSH_UID_GID`、`DSH_PROVIDER_ENV_FILE`、`DSH_CONFIG_DIR`、`DSH_WORKSPACE_DIR`、`DSH_DATA_DIR`、`DSH_NETWORK_ALIAS` 和 `DSH_NETWORK`。启动前创建专用网络。每个 DSH agent 使用独立的环境文件和项目名称。

~~~bash
docker compose --project-name fleet-dsh-alpha --env-file /absolute/path/alpha.env \
  --file packages/sdk/server/fleet-deploy/compose.yaml up -d --wait
~~~

Compose 健康检查用 `fleet.token` 向 DSH 私有端点认证。SDK 工作进程初始化并确认运行记录已可持久化后，Fleet 端点进入就绪状态。两项检查共用 60 秒的启动时限。

PM 的讨论运行在专用的 DSH 运行时中，使用独立的 `DSH_HOME`、工作目录和 Bearer token。在 Fleet 描述文件中设置 `discussion.baseURL` 和 `discussion.systemPrompt`，并将 `patches` 设为空列表。启动器使用 `sdk-minimal`，确认工作进程注册的工具数量为零后才公布 `discussion_profile`。讨论端点接受对话输入，并拒绝 Workflow 任务分配和研究运行。该配置使用已批准的模型，配置后可使用签名 AI Hub 回调。

对于 Workflow 角色，Fleet 在 `workflowEnvKeys` 中写入所选变量的名称。DSH 使用部署中已配置的值启动工作进程，并在经过认证的能力响应中提供这些值的 `workflow_environment_sha256` 校验凭据。生成凭据时使用部署修订版本以及工作进程 Fleet 端点所用的同一 Bearer token。SDK 工作进程确认已注册两个角色工具后，部署才声明支持 Workflow 任务。

Fleet 在经过认证的运行请求中提交 Tracker 任务分配和 Workflow 任务键。查询运行接收记录及重启后，这些信息仍与原生会话绑定。在已分配的运行中，`task_tracker` 和 `project_workflow` 工具使用当前任务和配置的服务身份调用已安装的 CLI。Shell 工具继续使用常规凭据过滤规则。

处理技术任务时，`task_tracker` 在启动阶段或提交带类型的结果提案前读取 Tracker 当前的生命周期状态。工具根据原生运行核对任务分配及绑定，并从读回结果取得写入所需的 fence。PM 保留 Draft 阶段的启动与完成命令。`project_workflow` 提交阶段报告前会核对同一任务分配。

PM 提交完成后的结果不确定时，用 `task_tracker` 的 `completion_operation` 和原操作键查询。用 `read_completion` 核对已保存的结果。即使 Tracker 已推进阶段，两种查询也会核对凭据属于发起请求的任务和执行。

提交技术任务结果前，调用 `task_tracker` 的 `upload_artifact`，提供 `file_name` 和报告全文。将返回的 `artifact.receipt` 写入带类型的结果。工作进程核对任务分配和校验和，然后删除临时上传文件。

用 `previous_result` 读取当前任务分配中已接受的前序结果。将结果里的附件引用与 SHA-256 提供给 `read_artifact`，读取经过校验的 UTF-8 报告。Architect 用 `save_decomposition` 保存计划，再用 `decomposition_revision` 读取已保存的修订版本。如果保存结果未知，重试前先用原操作键调用 `decomposition_operation` 查询。

Developer 的部署代包含 Fleet 工作区命令策略及其 SHA-256 摘要。传输层验证策略摘要和已安装工具后才开放工作区操作。该操作要求部署代的 Bearer token 和 `X-DSH-Deployment-Revision`。Fleet 按此策略准备检出目录。

在活动的 Developer 运行中，用 `forge_workspace` 读取分配的工作区和配置方案、推送确切的提交、读取远端候选、准备该份源码、运行已发布的检查并关联其 PR（Pull Request）。每次调用都会读取当前 Tracker 任务分配并核对 Forge 会话。如果准备或检查的结果未知，用原 Forge 操作 UUID 查询。用 Shell 编辑和提交本地文件。

在活动的 Reviewer 运行中，用 `forge_review` 列出任务关联的 PR，并读取每个 PR 的评审上下文。读取补丁、源码、检查凭据及发表评论时使用确切的 base 和 head SHA。根据 `next_offset` 继续读取，直到取得完整补丁。用原操作 UUID 查询已保存的评论。

在活动的 Tester 运行中，先调用 `forge_review` 的 `candidate` 操作。DSH 从已接受的 Reviewer 结果追溯到原始 Developer 结果，并按该结果中的 PR 和 head SHA 核对 Forge 证据。从候选的检查结果页读取流水线，再从该流水线的作业读取产物元数据。Tester 对 Forge 评审证据仅有读取权限。

两个角色读取 Forge 证据时均使用 Tracker 对当前分配的源绑定。如果当前分配或前序结果发生变化，DSH 会停止该 Forge 请求。

在活动的 DevOps 运行中，用 `forge_delivery` 读取已接受的结果、已发布的 Wiki 计划和分配的 Forge 工作区。用 `merge` 通过 Forge 合并已接受的 PR，并核对合并后的文件树与已测试的提交一致。用 `publication` 读取比对结果和原始构建发布记录。提交前，DSH 核对不可变提交、已发布的交付配方和活动的 DevOps 会话。用原 Forge 操作 UUID 查询或协调凭据。用 `environments` 查找目标，在目标环境验证已运行的候选版本后报告交付结果。

研究角色的部署代包含 Fleet 研究策略及其 SHA-256 摘要。确认已配置的访问范围并注册研究工具后，部署声明支持后台运行。Fleet 会话身份将工具绑定到原始研究运行及其 agent。研究角色的部署只允许在其分配的运行中使用该工具。

对于使用签名回调的 AI（人工智能）Hub 模型，Fleet 将已批准的回调来源写入 `hubCallbackOrigin`，并选择 `fleet-hub` 提供方。Base 在选用的 Fleet 描述文件旁挂载 `hub-callback.json`，其中包含该运行配置的回调凭据。工作进程注册传输后公布 `signed_hub_callback` 能力。每次请求都携带原生运行 ID 和稳定的请求 ID，使 Fleet 能验证已接收的运行，并在重试时读取原始结果。pi-ai 适配器使用其配置的请求传输读取已签名的 JSON 结果。

运行失败时，状态响应和终止事件会在 `error.message` 中提供可以安全显示的诊断信息。对于已有错误码的模型故障，`error.code` 标明原因。模型提供方的原始消息保留在原生会话日志中。
