# Basis-Image für Orca-Workspaces pro Umgebung (lokales Docker, Zugang per SSH).
# Enthält sshd, git, gh, Node 22, bun und Claude Code. Agent-Login und Git-Token
# kommen NICHT hier hinein: Login steckt im Auth-Image (docker-auth.sh),
# der Git-Token wird pro Container in docker-create.sh flüchtig gesetzt.
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends \
      openssh-server git jq curl ca-certificates gnupg sudo unzip xz-utils less procps \
 && install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli.gpg \
 && chmod go+r /etc/apt/keyrings/githubcli.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null \
 && apt-get install -y -qq --no-install-recommends gh nodejs \
 && rm -rf /var/lib/apt/lists/*

# Nutzer für SSH und Agent (ubuntu:24.04 bringt "ubuntu" mit UID 1000 mit; wir benennen klar um)
RUN userdel -r ubuntu 2>/dev/null || true \
 && useradd -m -u 1000 -s /bin/bash orca \
 && echo 'orca ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/orca && chmod 0440 /etc/sudoers.d/orca \
 && mkdir -p /run/sshd

# sshd: nur Schlüssel, kein Root-Login. Host-Keys entstehen pro Container im Entrypoint.
RUN printf '%s\n' 'PasswordAuthentication no' 'KbdInteractiveAuthentication no' 'PermitRootLogin no' \
      'PubkeyAuthentication yes' 'AllowUsers orca' > /etc/ssh/sshd_config.d/orca.conf \
 && rm -f /etc/ssh/ssh_host_*

COPY entrypoint.sh /usr/local/bin/orca-docker-ssh-entrypoint
RUN chmod 0755 /usr/local/bin/orca-docker-ssh-entrypoint

USER orca
ENV HOME=/home/orca
WORKDIR /home/orca
RUN curl -fsSL https://claude.ai/install.sh | bash \
 && curl -fsSL https://bun.sh/install | bash >/dev/null
# Login-Shells (SSH) und nicht-interaktive Shells finden claude und bun
RUN printf '%s\n' 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"' >> /home/orca/.profile \
 && sed -i '1i export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"' /home/orca/.bashrc
ENV PATH=/home/orca/.local/bin:/home/orca/.bun/bin:$PATH

USER root
EXPOSE 22
ENTRYPOINT ["/usr/local/bin/orca-docker-ssh-entrypoint"]
