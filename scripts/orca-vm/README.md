# Orca: Umgebung pro Workspace (lokales Docker über SSH)

Rezept `software-factory-docker` in `orca.yaml`: Jeder Orca-Workspace bekommt einen eigenen
Docker-Container (Ubuntu 24.04, sshd, git, gh, Node 22, bun, Claude Code). Orca verbindet sich
per SSH auf `127.0.0.1:<zufälliger Port>`. Kosten: keine, alles läuft lokal (Colima/Docker Desktop).

## Einmalig einrichten

```bash
colima start                                   # oder Docker Desktop
./scripts/orca-vm/docker-base-image.sh         # Basis-Image orca-sf-base:latest
./scripts/orca-vm/docker-auth.sh start         # Auth-Container starten
docker exec -it -u orca orca-sf-auth bash -lc 'claude auth login'   # Device-Flow im Browser
./scripts/orca-vm/docker-auth.sh commit        # Login prüfen, orca-sf-auth:latest committen
orca vm recipe doctor software-factory-docker --provision --json    # Live-Selbsttest
```

Der Claude-Login im Auth-Image läuft ab (aktuell ca. 30 Tage). Dann `docker-auth.sh start/commit`
wiederholen.

## Was wo liegt

| Datei | Zweck |
| --- | --- |
| `Dockerfile`, `entrypoint.sh` | Basis-Image; Host-Keys entstehen pro Container beim ersten Start |
| `docker-create.sh` | Container starten, Host-Key in `~/.ssh/known_hosts` eintragen, gh-Login, Repo klonen, SSH-Ergebnis ausgeben |
| `docker-suspend.sh` / `docker-resume.sh` | `docker stop` / `docker start` (Resume gibt neuen Port aus) |
| `docker-destroy.sh` | `docker rm -f`, räumt den `known_hosts`-Eintrag auf |
| `setup.sh` | `scripts.setup`: prüft git, node (>= 22.6), gh, bun |
| `~/.config/orca-software-factory/docker-state.json` | nicht geheime Verdrahtung (Image-Namen, Repo-URL) |
| `~/.config/orca-software-factory/ssh/` | lokaler SSH-Schlüssel für die Container |

State und Schlüssel liegen pro Nutzer (`ORCA_VM_HOME`, Standard `${XDG_CONFIG_HOME:-~/.config}/orca-software-factory`)
und nicht im Checkout. So ist egal, ob die Einrichtung in einem Worktree oder im primären Checkout lief:
Orca führt das Rezept immer aus dem primären Checkout aus und findet denselben Stand.
Gleichzeitige Läufe sind über einen Lock (`…/lock`) für Schlüssel und `~/.ssh/known_hosts` abgesichert.

## Zugangsdaten

- **Git:** `GH_TOKEN`/`GITHUB_TOKEN` oder `gh auth token` vom Desktop, nur per stdin an
  `gh auth login --with-token` im jeweiligen Container. Nie in Repo, State oder Image.
- **Claude:** nur im lokal committeten Auth-Image (`orca-sf-auth:latest`), nicht im Repo.

Hinweis: Der Rezept-Picker in Orca liest `orca.yaml` aus dem primären Checkout. Das Rezept taucht
als „Run on“-Option erst auf, wenn `orca.yaml` auf `main` liegt.
