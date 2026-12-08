FROM node:24-alpine AS codex
RUN npm install --prefix /tmp/openai --ignore-scripts --no-audit --no-fund @openai/codex@0.174.0 \
    && cp -a /tmp/openai/node_modules/@openai/codex-linux-*/vendor/* /opt/codex

FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends bash curl ca-certificates git
COPY --from=codex /opt/codex /opt/codex
ENV PATH="/opt/codex/bin:/opt/codex/codex-path:${PATH}"
RUN ln -s /opt/codex/bin/codex /usr/local/bin/codex \
    && ln -s /opt/codex/codex-path/rg /usr/local/bin/rg
WORKDIR /app
