#!/usr/bin/env bash
# Container-Entrypoint: eigene SSH-Host-Keys pro Container, Public Key aus der Umgebung, sshd im Vordergrund.
set -euo pipefail
ls /etc/ssh/ssh_host_*_key >/dev/null 2>&1 || ssh-keygen -A >/dev/null
if [ -n "${ORCA_SSH_PUBLIC_KEY:-}" ]; then
  install -d -m 0700 -o orca -g orca /home/orca/.ssh
  printf '%s\n' "$ORCA_SSH_PUBLIC_KEY" > /home/orca/.ssh/authorized_keys
  chown orca:orca /home/orca/.ssh/authorized_keys
  chmod 0600 /home/orca/.ssh/authorized_keys
fi
mkdir -p /run/sshd
exec /usr/sbin/sshd -D -e
