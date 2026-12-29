# DSH deployment for Fleet

English | [中文](README.zh.md)

Build the DSH image here. In a managed PDLC Kubernetes installation, Fleet owns the agent UUID, active revision, and start and stop requests. Base applies the generation with its private configuration, credentials, workspace, and data. Follow the [Base Kubernetes guide](https://github.com/FerrPOINT/services-base/blob/main/deploy/kubernetes/README.md) to configure and operate the managed agent.

## Image

For managed PDLC releases, use the reviewed commit on the shared `pdlc-runtime` branch, build one image for all DSH roles, and record its digest. Fleet and Base supply each role's existing configuration, credentials and authorized tools.

From the DSH checkout with its locked release build dependencies installed,
stage a new build context using the Node runtime pinned in the Dockerfile.
Pass the recorded source revision as the image build argument. Supply the
export of the `fleet-cli-validated` target from the accepted Linux AMD64 Base
build as `fleet-cli-source`. The target supplies the Tracker, Forge, Wiki and
Workflow binaries. The DSH image installs their Debian runtime
dependencies and `jq` for the Tracker skill's JSON commands. It checks CLI
availability, Tracker attachment pagination and decomposition, and Workflow
background support with networking disabled. Record the
source revision and digest of the CLI artifact in the DSH build receipt.
[Base Fleet CLI build](https://github.com/FerrPOINT/services-base/blob/main/deploy/FLEET_HERMES.md)

Supply the accepted Linux AMD64 Base runtime by digest as
`workspace-operator-runtime`. The DSH image copies the installed workspace
operator and verifies its executable in the target image. Record the runtime
digest in the same build receipt.

Supply the accepted Fleet packaging image by digest as `research-cli-source`.
It provides the Fleet CLI used to read and save findings. Record this digest
with the other image inputs.

The staged SDK, session bundle and JSONL verifier use the same event catalog
from the build commit. Before a Fleet custody transfer from the original PDLC-31
image, inspect its retained Session artifacts for the earlier experimental Fleet
interaction records. Require a reviewed conversion if such records exist.

~~~bash
packages/sdk/server/fleet-deploy/stage-image.sh /absolute/path/fleet-dsh-context
context=/absolute/path/fleet-dsh-context
docker buildx build --build-context fleet-cli-source=/absolute/path/fleet-cli-validated \
  --build-context "workspace-operator-runtime=docker-image://${PDLC_WORKSPACE_OPERATOR_RUNTIME:?}" \
  --build-context "research-cli-source=docker-image://${PDLC_RESEARCH_CLI_SOURCE:?}" \
  --build-arg SOURCE_REVISION="$(cat "$context/source-revision")" \
  --tag fleet-dsh:qualified "$context"
~~~

## Standalone image check with Compose

The Compose recipe starts the DSH HTTP service on a private network for image checks. Provide a disposable agent UUID and configuration in the mounted `fleet.json`.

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

The native addon loads directly from the image. Its writable cache is disabled
so the temporary filesystem can remain non-executable.

The configuration directory is mounted read-only. Store the bearer token in `fleet.token` using `fcd_<agent UUID>.<random 43 to 128 character secret>`. Keep the provider credential file private. The workspace and data directory must be distinct and writable by `DSH_UID_GID`.

Set `DSH_IMAGE`, `DSH_UID_GID`, `DSH_PROVIDER_ENV_FILE`, `DSH_CONFIG_DIR`,
`DSH_WORKSPACE_DIR`, `DSH_DATA_DIR`, `DSH_NETWORK_ALIAS` and `DSH_NETWORK` in
the Compose environment file. Create the dedicated network before launch.
Use a separate environment file and project name for every DSH agent.

~~~bash
docker compose --project-name fleet-dsh-alpha --env-file /absolute/path/alpha.env \
  --file packages/sdk/server/fleet-deploy/compose.yaml up -d --wait
~~~

The Compose health check authenticates to the private DSH endpoint with `fleet.token`.
The Fleet endpoint becomes ready after the SDK worker initializes and confirms
the durable run store. Both checks share one 60-second startup deadline.

A PM discussion runs in a dedicated DSH runtime with its own `DSH_HOME`, working directory, and Bearer token. Set `discussion.baseURL` and `discussion.systemPrompt` in the Fleet descriptor and set `patches` to an empty list. The launcher uses `sdk-minimal` and advertises `discussion_profile` after verifying that the worker has registered zero tools. The discussion endpoint accepts conversational input and rejects Workflow assignments and research runs. The profile uses the approved model and supports signed AI Hub callbacks when configured.

For a Workflow role, Fleet puts the selected variable names in `workflowEnvKeys`.
DSH starts the worker with those installed values and publishes their
`workflow_environment_sha256` proof in the authenticated capabilities response.
The proof uses the deployment revision and the same bearer token as the worker's
Fleet endpoint. The SDK worker confirms that it registered both role tools
before the deployment advertises Workflow task support.

Fleet submits the Tracker assignment and Workflow key on the authenticated run
request. They stay with the native session across acceptance lookup and
restart. In an assigned run, the `task_tracker` and `project_workflow` tools
invoke the installed CLI with that run's task and its configured service
identity. Shell tools retain the normal credential filtering.

For technical work, `task_tracker` reads the current Tracker lifecycle before starting the stage or proposing a typed result. It checks the assignment and binding against the native run and takes the fence from that readback. The PM retains its Draft start and completion commands. `project_workflow` checks the same assignment before submitting a phase report.

For PM completion, use `task_tracker` and `completion_operation` with the original operation key after an uncertain submission. Use `read_completion` to verify the retained result. Both reads check that the receipt belongs to the task and execution that requested it, including after Tracker advances the stage.

In a technical assignment, call `task_tracker` with `upload_artifact`,
`file_name`, and the complete text of the report before proposing the result.
Use the returned `artifact.receipt` in the typed result. The worker checks the
assignment and checksum, then removes the temporary upload file.

Use `previous_result` to read the accepted predecessor from the current assignment. Use `read_artifact` with that result's attachment reference and SHA-256 to read a sealed UTF-8 report. An Architect saves the plan with `save_decomposition` and reads the saved revision with `decomposition_revision`. After an uncertain save, use `decomposition_operation` with the original operation key before retrying.

The Developer generation includes Fleet's workspace command policy and its SHA-256 digest. The transport exposes the workspace operation only when the policy digest and installed tools are verified. The operation requires the generation's bearer token and `X-DSH-Deployment-Revision`. Fleet prepares the checkout through this policy.

In the active Developer run, use `forge_workspace` to read the assigned workspace and profile, push an exact commit, read the remote candidate, prepare that source, run published checks, and link its pull request. The tool reads the current Tracker assignment and verifies the Forge session for each call. Use the original Forge operation UUID to read an uncertain prepare or check. Use the shell to edit and commit local files.

In the active Reviewer run, use `forge_review` to list the task's pull requests and read each PR's review context. Use the exact base and head SHAs for patches, source, check receipts, and comments. Follow `next_offset` to read each patch completely. Read a saved comment by its original operation UUID.

In the active Tester run, start with `forge_review` and its `candidate` action. DSH follows the accepted Reviewer result to the original Developer result and checks Forge evidence against its pull requests and head SHAs. Read a pipeline from the candidate's check page and artifact metadata from a job in that pipeline. Tester has read-only access to Forge review evidence.

For Forge reads, both roles use the Tracker source binding for their current assignment. If its assignment or preceding result changes, DSH stops the Forge request.

In the active DevOps run, use `forge_delivery` to read the accepted results, the published Wiki plan, and the assigned Forge workspace. Use `merge` to merge the accepted pull requests through Forge and verify that each merged tree matches its tested commit. Use `publication` to read those comparisons and the original build publication. Before submission DSH checks the immutable commit, published delivery recipe, and active DevOps session. Use the original Forge operation UUID to read or reconcile the receipt. Read the target through `environments` and verify the served candidate there before reporting delivery.

The research generation includes Fleet's research policy and its SHA-256
digest. It advertises background run support after confirming the installed
scope and registering the research tool. The Fleet session identity binds the
tool to the original research run and its agent. Research deployments allow
only that tool in the assigned run.

For a signed AI Hub model, Fleet writes the approved callback origin into
`hubCallbackOrigin` and selects the `fleet-hub` provider. Base mounts
`hub-callback.json` next to the selected Fleet descriptor with that profile's
callback credential.
The worker publishes `signed_hub_callback` after registering the transport.
Each request carries the native run ID and a stable request ID so Fleet can
verify the accepted run and read the original result on retry. The pi-ai
adapter reads the signed JSON result through its configured request transport.

Failed runs include a safe diagnostic in `error.message` in the status response and terminal event. For model failures with a known code, `error.code` identifies the cause. Raw provider messages stay in the native session log.
