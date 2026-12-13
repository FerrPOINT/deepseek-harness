# syntax=docker/dockerfile:1
FROM node@sha256:e0e989b967dacc279681ed81774b2ce9eeebbb0efb8e0c427573235bebf1eda1

WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,id=dsh-fleet-npm,target=/root/.npm \
    npm ci --omit=dev --no-audit --no-fund \
    && ./node_modules/.bin/dsh --version

ARG SOURCE_REVISION
LABEL org.opencontainers.image.revision="${SOURCE_REVISION}"

# Bundles from the same source revision as the private Fleet transport.
COPY agent-loop.mjs /app/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js
COPY session.mjs /app/node_modules/@deepseek-ai/dsh-session/lib/index.js
COPY sdk-server.mjs /app/node_modules/@deepseek-ai/dsh-sdk-jsonrpc-server/lib/index.js
COPY llm-pi-ai.mjs /app/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js
COPY session-verifier.cjs /app/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/worker.cjs
COPY fleet/ /app/node_modules/@deepseek-ai/dsh-sdk-jsonrpc-server/src/fleet/

# Use the CLI packages validated by the Base fleet-cli-validated stage.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates coreutils git jq libssl3 python3 util-linux \
    && rm -rf /var/lib/apt/lists/*
COPY --from=fleet-cli-source /usr/local/bin/task-tracker /usr/local/bin/cicd-cli /usr/local/bin/wiki /usr/local/bin/
COPY --from=fleet-cli-source /opt/project-workflow /opt/project-workflow
COPY --from=workspace-operator-runtime /opt/pdlc-workspace /opt/pdlc-workspace
COPY --from=research-cli-source /usr/local/bin/fleet-control /usr/local/bin/fleet-control
RUN ln -s /opt/project-workflow/bin/project-workflow /usr/local/bin/project-workflow

ENV PATH="/app/node_modules/.bin:/opt/project-workflow/bin:${PATH}" \
    PYTHONDONTWRITEBYTECODE=1 \
    DSH_HOME=/data \
    HOME=/data
USER node
RUN --network=none task-tracker --help >/dev/null \
    && cicd-cli --help >/dev/null \
    && wiki --help >/dev/null \
    && project-workflow --help >/dev/null \
    && fleet-control background findings --help >/dev/null \
    && test ! -w /opt/pdlc-workspace/bin/pdlc-dev-workspace-operator \
    && /opt/pdlc-workspace/bin/pdlc-dev-workspace-operator --help >/dev/null \
    && jq -ne '{role:"project_manager"} | .role == "project_manager"' >/dev/null \
    && /opt/project-workflow/bin/python -B -c 'from project_workflow.interfaces.cli import configured; assert configured.PROTOCOL == "configured-cli-v1"'
ENTRYPOINT ["node", "/app/node_modules/@deepseek-ai/dsh-sdk-jsonrpc-server/src/fleet/serve.mjs", "/etc/dsh/fleet.json"]
