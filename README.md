# agent-memories

A small self-hosted server that gives your AI coding sessions one shared memory across all your machines. Work on a
laptop, continue on a server, and look up what was done, decided or fixed on either one.

It has two parts:

| Part | Where it runs | What it does |
|---|---|---|
| **agent-memories** (this repo) | One server | Stores memories in PostgreSQL, with an HTTP API and a web dashboard |
| **[agent-memory](https://github.com/binjuhor/agent-memory-skill)** | Every machine you code on | Skill that sends Claude Code, OpenCode and Codex sessions to the server, and searches them |

```text
Laptop   ── agent-memory ──┐
Desktop  ── agent-memory ──┼── HTTP + token ──> API and dashboard (:8765) ──> PostgreSQL
Server   ── agent-memory ──┘
```

Each session is stored once: your requests plus the assistant's final answer, not the full conversation. Syncing again
updates that memory. You can also save notes and handoffs by hand. Memories are grouped by project folder name, so use
the same folder name on every machine.

All coding tools share the same memories. A label shows which one each came from: `claude-code`, `opencode` or `codex`.

## Set up the server

You need Docker with Docker Compose, and Git. Both repositories are private, so your GitHub account needs access to them
and an SSH key on each machine.

1. **Get the code and create the settings file:**

   ```bash
   git clone git@github.com:binjuhor/agent-memories.git
   cd agent-memories
   cp .env.example .env
   chmod 600 .env
   ```

2. **Fill in both values in `.env`.** Run `openssl rand -hex 32` once for each:

   | Variable | Used for |
   |---|---|
   | `POSTGRES_PASSWORD` | Database password. Use the hex format, because it becomes part of a connection URL. |
   | `API_TOKEN` | Signs in to the dashboard and authorizes every client. |

3. **Start it and check that it answers:**

   ```bash
   docker compose up -d
   curl http://localhost:8765/health
   ```

   Expect `{"status":"ok"}`. The first start takes longer because the API container installs its Python packages. If
   there is no answer yet, follow along with `docker compose logs -f api`. Tables are created automatically.

4. **Open the dashboard** at `http://YOUR_SERVER:8765` and sign in with `API_TOKEN`.

> **Security:** port 8765 listens on every network interface over plain HTTP, so the token and your memories are not
> encrypted in transit. Keep it on a trusted network or VPN, or put an HTTPS reverse proxy in front of it. Do not
> expose the port directly to the internet.

## Set up each machine

The server receives nothing until a machine has the agent-memory skill. You need Git and Python 3.9 or newer.

1. **Install the skill:**

   ```bash
   mkdir -p ~/.agents/skills
   git clone git@github.com:binjuhor/agent-memory-skill.git ~/.agents/skills/agent-memory
   ```

2. **Add the server to `~/.zshrc`** (or `~/.bashrc`). The token is the server's `API_TOKEN`:

   ```bash
   export CLAUDE_MEM_SERVER="http://YOUR_SERVER:8765"
   export CLAUDE_MEM_TOKEN="your_api_token"
   ```

3. **Load the settings and turn on automatic sync:**

   ```bash
   source ~/.zshrc
   python3 ~/.agents/skills/agent-memory/client.py setup
   ```

   `setup` covers Claude Code, OpenCode and Codex, whichever are installed, and links the skill into `~/.claude/skills` for
   Claude Code.

4. **Restart your coding tools from that same terminal.** Terminals that were already open do not have the new variables.
   For OpenCode, run `opencode service restart`, which interrupts any running OpenCode session. In Codex, run `/hooks`
   once and trust the new hook.

Sessions now sync by themselves: when a Claude Code or Codex session ends, and about 30 seconds after OpenCode finishes
answering. The [agent-memory README](https://github.com/binjuhor/agent-memory-skill#readme) covers each tool, and IDE and
desktop apps.

### Bring in your existing history

Automatic sync only covers recent sessions, so do this once on each machine:

| History from | Command | What is sent |
|---|---|---|
| Claude Code, OpenCode v2, Codex | `client.py sync` | Every session still stored on this machine, from all three tools at once |
| [claude-mem](https://github.com/thedotmack/claude-mem) | `client.py import-claude-mem` | Its finished memories, plus sessions that only have prompts |

```bash
python3 ~/.agents/skills/agent-memory/client.py check   # list what is missing
python3 ~/.agents/skills/agent-memory/client.py sync

# Only if you used claude-mem:
python3 ~/.agents/skills/agent-memory/client.py import-claude-mem --dry-run
python3 ~/.agents/skills/agent-memory/client.py import-claude-mem
```

Run `sync` first, because its sessions are more complete than the prompts in claude-mem. This server replaces claude-mem,
so you can uninstall that plugin once its memories are in the dashboard.

> **Import claude-mem before merging projects.** After a merge, importing the same database again adds its memories a
> second time under the old project name. It also brings back claude-mem memories you permanently deleted.

## Everyday use

Run these inside a project folder, or ask the assistant to do it for you:

```bash
python3 ~/.agents/skills/agent-memory/client.py recent
python3 ~/.agents/skills/agent-memory/client.py search "nginx"
python3 ~/.agents/skills/agent-memory/client.py save handoff "Login works; next step is adding tests"
```

In the dashboard you can search and filter memories, move them to the trash, restore them, or delete them permanently.
A permanently deleted session is not added back by a later sync.

To combine two projects, for example after renaming a folder, select the old one and choose **Merge into…**. Its
memories, including trashed ones, move to the project you pick. This cannot be undone from the dashboard, so make a
backup first. Rename the old folder on every machine too, or its sessions will keep syncing under the old name.

## Backups

All data is in `data/postgres`. Create a dump with:

```bash
./scripts/backup-database.sh
```

Dumps go to `~/backups/claude-cloud-mem` and are deleted after 14 days. Pass another folder as the first argument, or
set `KEEP_DAYS` to change that. To back up every night at 03:00, add this with `crontab -e`:

```cron
0 3 * * * /path/to/agent-memories/scripts/backup-database.sh >> $HOME/agent-memories-backup.log 2>&1
```

Restoring **replaces the current memories** with those in the dump. Run it from the project folder:

```bash
docker compose exec -T db pg_restore -U claude -d claudemem --clean --if-exists < FILE.dump
```

## Moving to another server

Move a database dump rather than the project folder. `git clone` does not bring `data/` or `.env`, and copying
`data/postgres` while the database is running can corrupt the copy. A dump also works when the new server has a
different CPU type, such as ARM.

1. **On the old server, stop the API and create a dump.** Stopping the API prevents new memories from being missed:

   ```bash
   docker compose stop api
   ./scripts/backup-database.sh
   docker compose exec -T db psql -U claude -d claudemem -c "select count(*) from memories"
   ```

2. **Copy the dump and `.env` to the new server.** Use the dump path printed by the script:

   ```bash
   scp ~/backups/claude-cloud-mem/FILE.dump .env USER@NEW_SERVER:
   ```

3. **On the new server, restore the dump before starting the API:**

   ```bash
   git clone git@github.com:binjuhor/agent-memories.git
   cd agent-memories
   mv ~/.env .env
   chmod 600 .env
   docker compose up -d db
   until docker compose exec -T db pg_isready -h localhost -U claude; do sleep 1; done
   docker compose exec -T db pg_restore -U claude -d claudemem --clean --if-exists < ~/FILE.dump
   docker compose exec -T db psql -U claude -d claudemem -c "select count(*) from memories"
   docker compose up -d
   curl http://localhost:8765/health
   ```

   The count should match the one from step 1.

4. **Point every machine at the new server.** Change `CLAUDE_MEM_SERVER` in `~/.zshrc` (or `~/.bashrc`), then restart
   Claude Code from a new terminal. The token stays the same because `.env` was copied.

5. **Finish up.** Add the nightly backup to `crontab -e` on the new server and remove it from the old one. Run
   `docker compose down` on the old server, and keep its files until you have checked the new one.

If the new server is reachable from the internet, read the security note under
[Set up the server](#set-up-the-server) before starting the API.

## Updating

```bash
./scripts/backup-database.sh
git pull
docker compose up -d
docker compose restart api
```

Update the skill on each machine, then run `setup` again to add anything new:

```bash
git -C ~/.agents/skills/agent-memory pull
python3 ~/.agents/skills/agent-memory/client.py setup
```

If a machine still has the skill in `~/.claude/skills`, or under its old name `homelab-mem`, follow
[Updating](https://github.com/binjuhor/agent-memory-skill#updating) in the skill's README once instead.

If you used an earlier version without tool labels, run `client.py sync` once on each machine, after updating the server.
It labels the sessions still stored there. Older memories without a stored session stay unlabelled.

## API

Every `/memories` endpoint needs an `Authorization: Bearer API_TOKEN` header. Interactive documentation is at `/docs`.

| Endpoint | Purpose |
|---|---|
| `GET /health` | Check that the API is running (no token) |
| `POST /memories` | Save one memory |
| `POST /memories/batch` | Save up to 500 memories, with an optional dry run |
| `GET /memories/recent` | Latest memories of a project |
| `GET /memories/search` | Search the text of a project's memories |
| `GET /memories` | List with filters, sorting and paging |
| `GET /memories/facets` | Counts by project, machine, kind and tool |
| `POST /memories/bulk` | Trash, restore or permanently delete |
| `POST /memories/merge` | Move all memories of one project into another |

## Project layout

```text
app/main.py                  API and database tables
app/static/                  Dashboard (plain HTML, CSS and JavaScript, no build step)
compose.yml                  API and PostgreSQL containers
scripts/backup-database.sh   Database backup
data/                        Database files (not in Git)
```

Changes in `app/static/` show up after a browser refresh. After changing `app/main.py`, run
`docker compose restart api`.

## Troubleshooting

| Problem | Fix |
|---|---|
| `set it in .env` when starting | `.env` is missing or one of its two values is empty. |
| API logs show `password authentication failed` | `POSTGRES_PASSWORD` only applies when the database is first created. Put the original value back in `.env`, or change the password inside PostgreSQL too. |
| API logs show `connection refused` on first start | The database was still starting. The API restarts by itself; wait a few seconds. |
| `Not configured: set CLAUDE_MEM_SERVER and CLAUDE_MEM_TOKEN` | Exit Claude Code, run `source ~/.zshrc`, and start it again from that terminal. |
| `Server answered 401` | `CLAUDE_MEM_TOKEN` does not match the server's `API_TOKEN`. |
| Sessions are missing | Read `~/.claude/agent-memory.log`, then run `client.py check`. |

## Contact

Binjuhor - [hi@binjuhor.com](mailto:hi@binjuhor.com)

## License

[MIT](LICENSE.md)
