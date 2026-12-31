# Job-Image: Jeder Factory-Job läuft in einem eigenen Container aus diesem Image.
# Enthält Claude Code, Codex CLI, Gemini CLI, GitHub CLI, git, Node und einen Chromium für Screenshots/E2E-Tests.
FROM mcr.microsoft.com/playwright:v1.65.0-noble

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends git jq curl ca-certificates gnupg \
 && install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli.gpg \
 && chmod go+r /etc/apt/keyrings/githubcli.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update -qq && apt-get install -y -qq gh \
 && rm -rf /var/lib/apt/lists/*

# Playwright als globales Paket (Browser sind im Basis-Image schon vorhanden)
RUN npm install -g playwright@1.65.0 && npm cache clean --force
# Offizielle Codex CLI, für reproduzierbare Builds auf eine geprüfte Version festgelegt.
ARG CODEX_VERSION=0.174.0
RUN npm install -g @openai/codex@${CODEX_VERSION} && npm cache clean --force
# Offizielle Gemini CLI (Google, gleiche Modellfamilie wie Antigravity), ebenfalls festgelegt.
ARG GEMINI_CLI_VERSION=0.70.0
RUN npm install -g @google/gemini-cli@${GEMINI_CLI_VERSION} && npm cache clean --force
ENV NODE_PATH=/usr/lib/node_modules

# Factory-Werkzeuge, Playbook und Workflow
COPY image/bin/ /usr/local/bin/
COPY image/entrypoint.sh image/checkout-branch.sh image/secure-work.sh /factory/
COPY image/preview.sh /factory/preview.sh
COPY image/improve.sh /factory/improve.sh
COPY image/agent-utils.mjs image/run-agent.mjs /factory/
COPY playbooks/factory.md /factory/playbook.md
COPY playbooks/improve.md /factory/improve.md
COPY workflows/ /factory/workflows/
RUN chmod +x /usr/local/bin/factory-* /factory/entrypoint.sh /factory/checkout-branch.sh /factory/secure-work.sh /factory/preview.sh /factory/improve.sh

# Claude Code als normaler Nutzer installieren (offizieller Installer)
USER pwuser
ENV HOME=/home/pwuser
RUN curl -fsSL https://claude.ai/install.sh | bash
# Python-Projekte: uv (verwaltet Python-Versionen und Pakete selbst)
RUN curl -LsSf https://astral.sh/uv/install.sh | sh
ENV PATH=/home/pwuser/.local/bin:$PATH
# Office- und PDF-Dateien lokal in Markdown umwandeln
ARG MARKITDOWN_VERSION=0.1.10
RUN uv tool install "markitdown[docx,pdf,pptx,xlsx]==${MARKITDOWN_VERSION}" && uv cache clean
# Gemeinsame Skills für alle Repos und Automatisierungen
COPY --chown=pwuser:pwuser image/skills/ /factory/shared-skills/
COPY image/install-shared-skills.sh /factory/install-shared-skills.sh
RUN bash /factory/install-shared-skills.sh /factory/shared-skills
# IPv4 priorisieren (verhindert Hänger der Gemini CLI auf IPv6-Routen im Container)
ENV NODE_OPTIONS=--dns-result-order=ipv4first

WORKDIR /work
ENTRYPOINT ["/factory/entrypoint.sh"]
