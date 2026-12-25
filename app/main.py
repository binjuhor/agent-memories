import hmac
import os
from datetime import date, datetime
from pathlib import Path
from typing import Literal, Optional
import psycopg2
from psycopg2.extras import RealDictCursor
from fastapi import Depends, FastAPI, Header, HTTPException, Query
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

STATIC_DIR = Path(__file__).parent / "static"

app = FastAPI()
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
DB_URL = os.environ["DATABASE_URL"]
API_TOKEN = os.environ["API_TOKEN"]

def get_conn():
    return psycopg2.connect(DB_URL, cursor_factory=RealDictCursor)

@app.on_event("startup")
def init_db():
    with get_conn() as conn, conn.cursor() as cur:
        cur.execute("""
            CREATE TABLE IF NOT EXISTS memories (
                id SERIAL PRIMARY KEY,
                project TEXT NOT NULL,
                machine TEXT,
                kind TEXT DEFAULT 'note',
                content TEXT NOT NULL,
                created_at TIMESTAMPTZ DEFAULT NOW()
            );
        """)
        # Rows with deleted_at set are in the trash: hidden from clients, still restorable.
        cur.execute("ALTER TABLE memories ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;")
        # The coding tool a memory came from. NULL when unknown, such as for older memories.
        cur.execute("ALTER TABLE memories ADD COLUMN IF NOT EXISTS tool TEXT;")
        # One memory per Claude session, so syncing again updates it instead of adding another.
        cur.execute("ALTER TABLE memories ADD COLUMN IF NOT EXISTS session_id TEXT;")
        cur.execute("CREATE UNIQUE INDEX IF NOT EXISTS memories_session_id_key ON memories (session_id);")
        cur.execute("CREATE INDEX IF NOT EXISTS memories_project_created_idx ON memories (project, created_at);")
        # Remembers permanently deleted sessions so the next sync does not bring them back.
        cur.execute("CREATE TABLE IF NOT EXISTS purged_sessions (session_id TEXT PRIMARY KEY);")

class MemoryIn(BaseModel):
    project: str
    machine: str = "unknown"
    kind: str = "note"
    content: str
    tool: Optional[str] = None
    created_at: Optional[datetime] = None
    session_id: Optional[str] = None

class MemoryBatch(BaseModel):
    items: list[MemoryIn] = Field(min_length=1, max_length=500)
    dry_run: bool = False
    # Leaves sessions that are already stored untouched, for sources less complete than a transcript.
    only_missing: bool = False

def check_auth(authorization: str):
    if not hmac.compare_digest(authorization.encode(), f"Bearer {API_TOKEN}".encode()):
        raise HTTPException(status_code=401, detail="Unauthorized")

def require_auth(authorization: str = Header(default="")):
    check_auth(authorization)

class MemoryFilter(BaseModel):
    project: Optional[str] = None
    machine: Optional[str] = None
    kind: Optional[str] = None
    tool: Optional[str] = None
    q: Optional[str] = None
    before: Optional[date] = None
    trashed: bool = False

class BulkAction(BaseModel):
    """Targets either explicit ids or every row matching a filter."""
    action: Literal["trash", "restore", "purge"]
    ids: Optional[list[int]] = Field(default=None, min_length=1, max_length=1000)
    filter: Optional[MemoryFilter] = None
    expected_count: Optional[int] = None

class ProjectMerge(BaseModel):
    source: str = Field(min_length=1)
    target: str = Field(min_length=1)
    # Memories outside the trash that the caller saw in the source project.
    expected_count: int

BULK_SQL = {
    "trash": "UPDATE memories SET deleted_at = NOW()",
    "restore": "UPDATE memories SET deleted_at = NULL",
    "purge": "DELETE FROM memories",
}

SORT_SQL = {
    "newest": "created_at DESC, id DESC",
    "oldest": "created_at ASC, id ASC",
    "largest": "length(content) DESC, id DESC",
}

def build_where(f: MemoryFilter):
    clauses = ["deleted_at IS NOT NULL" if f.trashed else "deleted_at IS NULL"]
    params = []
    for column in ("project", "machine", "kind", "tool"):
        value = getattr(f, column)
        if value:
            clauses.append(f"{column} = %s")
            params.append(value)
    if f.q:
        # Match wildcards literally so a bulk delete never hits more than the text searched for.
        escaped = f.q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        clauses.append("content ILIKE %s")
        params.append(f"%{escaped}%")
    if f.before:
        clauses.append("created_at < %s")
        params.append(f.before)
    return " AND ".join(clauses), params

@app.get("/", include_in_schema=False)
def index():
    return FileResponse(STATIC_DIR / "index.html", headers={
        "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; "
                                   "connect-src 'self'; img-src data:; base-uri 'none'; "
                                   "form-action 'none'; frame-ancestors 'none'",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-cache",
    })

@app.get("/health")
def health():
    return {"status": "ok"}

def store_memory(cur, item: MemoryIn, only_missing: bool = False):
    """Save one memory and return (status, id). Trashed rows count as stored and stay trashed."""
    if item.session_id:
        cur.execute("SELECT 1 FROM purged_sessions WHERE session_id = %s", (item.session_id,))
        if cur.fetchone():
            return "purged", None
        cur.execute("SELECT id, content, tool FROM memories WHERE session_id = %s", (item.session_id,))
        existing = cur.fetchone()
        if existing and (only_missing or existing["content"] == item.content):
            if only_missing or not item.tool or existing["tool"] == item.tool:
                return "unchanged", existing["id"]
            # Only the label is new. Leave the project alone, as it may have been merged into another one.
            cur.execute("UPDATE memories SET tool = %s WHERE id = %s", (item.tool, existing["id"]))
            return "updated", existing["id"]
    elif item.created_at:
        # Imports carry the original timestamp, so the same moment and title means the same memory.
        cur.execute(
            "SELECT id FROM memories WHERE project = %s AND created_at = %s AND kind = %s "
            "AND split_part(content, ' | ', 1) = split_part(%s, ' | ', 1) LIMIT 1",
            (item.project, item.created_at, item.kind, item.content),
        )
        existing = cur.fetchone()
        if existing:
            return "unchanged", existing["id"]
    cur.execute(
        "INSERT INTO memories (project, machine, kind, tool, content, created_at, session_id) "
        "VALUES (%s, %s, %s, %s, %s, COALESCE(%s, NOW()), %s) "
        "ON CONFLICT (session_id) DO UPDATE SET project = EXCLUDED.project, machine = EXCLUDED.machine, "
        "kind = EXCLUDED.kind, tool = COALESCE(EXCLUDED.tool, memories.tool), content = EXCLUDED.content, created_at = EXCLUDED.created_at "
        "RETURNING id, (xmax = 0) AS inserted",
        (item.project, item.machine, item.kind, item.tool, item.content, item.created_at, item.session_id),
    )
    row = cur.fetchone()
    return ("saved" if row["inserted"] else "updated"), row["id"]

@app.post("/memories")
def add_memory(item: MemoryIn, authorization: str = Header(default="")):
    check_auth(authorization)
    with get_conn() as conn, conn.cursor() as cur:
        status, memory_id = store_memory(cur, item)
        return {"status": status, "id": memory_id}

@app.post("/memories/batch", dependencies=[Depends(require_auth)])
def add_batch(batch: MemoryBatch):
    with get_conn() as conn, conn.cursor() as cur:
        statuses = [store_memory(cur, item, batch.only_missing)[0] for item in batch.items]
        if batch.dry_run:
            conn.rollback()
        return {"statuses": statuses}

@app.get("/memories/recent")
def get_recent(project: str, limit: int = 10, authorization: str = Header(default="")):
    check_auth(authorization)
    with get_conn() as conn, conn.cursor() as cur:
        cur.execute(
            "SELECT machine, kind, tool, content, created_at FROM memories WHERE project = %s AND deleted_at IS NULL ORDER BY created_at DESC LIMIT %s",
            (project, limit)
        )
        return cur.fetchall()

@app.get("/memories/search")
def search_memories(project: str, q: str, authorization: str = Header(default="")):
    check_auth(authorization)
    with get_conn() as conn, conn.cursor() as cur:
        cur.execute(
            "SELECT machine, kind, tool, content, created_at FROM memories WHERE project = %s AND deleted_at IS NULL AND content ILIKE %s ORDER BY created_at DESC LIMIT 15",
            (project, f"%{q}%")
        )
        return cur.fetchall()

@app.get("/memories", dependencies=[Depends(require_auth)])
def list_memories(
    project: Optional[str] = None,
    machine: Optional[str] = None,
    kind: Optional[str] = None,
    tool: Optional[str] = None,
    q: Optional[str] = None,
    before: Optional[date] = None,
    trashed: bool = False,
    sort: Literal["newest", "oldest", "largest"] = "newest",
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
):
    where, params = build_where(MemoryFilter(
        project=project, machine=machine, kind=kind, tool=tool, q=q, before=before, trashed=trashed,
    ))
    with get_conn() as conn, conn.cursor() as cur:
        cur.execute(f"SELECT COUNT(*) AS total FROM memories WHERE {where}", params)
        total = cur.fetchone()["total"]
        cur.execute(
            "SELECT id, project, machine, kind, tool, content, created_at FROM memories "
            f"WHERE {where} ORDER BY {SORT_SQL[sort]} LIMIT %s OFFSET %s",
            [*params, limit, offset],
        )
        return {"total": total, "items": cur.fetchall()}

@app.get("/memories/facets", dependencies=[Depends(require_auth)])
def get_facets(trashed: bool = False):
    where, _ = build_where(MemoryFilter(trashed=trashed))
    with get_conn() as conn, conn.cursor() as cur:
        facets = {}
        for column in ("project", "machine", "kind", "tool"):
            cur.execute(
                f"SELECT {column} AS value, COUNT(*) AS count FROM memories "
                f"WHERE {where} AND {column} IS NOT NULL GROUP BY {column} ORDER BY count DESC, value"
            )
            facets[column] = cur.fetchall()
        cur.execute(
            "SELECT COUNT(*) FILTER (WHERE deleted_at IS NULL) AS active, "
            "COUNT(*) FILTER (WHERE deleted_at IS NOT NULL) AS trashed FROM memories"
        )
        facets["totals"] = cur.fetchone()
        return facets

@app.post("/memories/merge", dependencies=[Depends(require_auth)])
def merge_projects(req: ProjectMerge):
    if req.source == req.target:
        raise HTTPException(status_code=422, detail="Choose two different projects")
    with get_conn() as conn, conn.cursor() as cur:
        # A mistyped target would otherwise silently become a new project.
        cur.execute("SELECT 1 FROM memories WHERE project = %s AND deleted_at IS NULL LIMIT 1", (req.target,))
        if not cur.fetchone():
            raise HTTPException(status_code=404, detail=f'Project "{req.target}" has no memories. Nothing was changed.')
        # Trashed rows move too, so restoring one later does not bring the old project back.
        cur.execute(
            "UPDATE memories SET project = %s WHERE project = %s RETURNING deleted_at", (req.target, req.source),
        )
        rows = cur.fetchall()
        active = sum(row["deleted_at"] is None for row in rows)
        # Raising here rolls back, so nothing changes if the project differs from what was confirmed.
        if active != req.expected_count:
            raise HTTPException(
                status_code=409,
                detail=f"Expected {req.expected_count} memories but {active} match now. Nothing was changed.",
            )
        return {"moved": active, "moved_trashed": len(rows) - active}

@app.post("/memories/bulk", dependencies=[Depends(require_auth)])
def bulk_action(req: BulkAction):
    if (req.ids is None) == (req.filter is None):
        raise HTTPException(status_code=422, detail="Provide either ids or filter")
    if req.filter is not None and req.expected_count is None:
        raise HTTPException(status_code=422, detail="expected_count is required with filter")

    # Only trashed rows can be restored or purged, whatever the caller's filter says.
    target = (req.filter or MemoryFilter()).model_copy(update={"trashed": req.action != "trash"})
    where, params = build_where(target)
    if req.ids is not None:
        where += " AND id = ANY(%s)"
        params.append(req.ids)

    with get_conn() as conn, conn.cursor() as cur:
        if req.action == "purge":
            cur.execute(
                "INSERT INTO purged_sessions (session_id) SELECT session_id FROM memories "
                f"WHERE {where} AND session_id IS NOT NULL ON CONFLICT DO NOTHING", params,
            )
        cur.execute(f"{BULK_SQL[req.action]} WHERE {where}", params)
        affected = cur.rowcount
        # Raising here rolls back, so nothing changes if the matches differ from what was confirmed.
        if req.expected_count is not None and affected != req.expected_count:
            raise HTTPException(
                status_code=409,
                detail=f"Expected {req.expected_count} memories but {affected} match now. Nothing was changed.",
            )
        return {"action": req.action, "affected": affected}
