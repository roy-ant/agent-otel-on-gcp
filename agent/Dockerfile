FROM node:22-slim

# Pin the Claude Code CLI version. The Agent SDK shells out to this CLI, which
# is what actually emits the claude_code.* OTel spans. Earlier CLI builds had a
# span-nesting bug (llm_request/tool spans appeared as orphan roots) — re-verify
# the trace waterfall if you bump this.
ARG CLAUDE_CODE_VERSION=2.1.174
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}

WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci

COPY *.ts ./
RUN npm run build && npm prune --omit=dev

# node:*-slim ships a `node` user at UID 1000 — reuse it rather than creating
# another (a second useradd at the same UID fails the build).
RUN mkdir -p /tmp/agent-workspace \
 && chown -R node:node /app /tmp/agent-workspace
USER node

ENV PORT=8080 NODE_ENV=production
EXPOSE 8080

CMD ["node", "dist/server.js"]
