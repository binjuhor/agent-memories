import os
from typing import Optional
import psycopg2
from psycopg2.extras import RealDictCursor
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel

app = FastAPI()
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

class MemoryIn(BaseModel):
    project: str
    machine: str = "unknown"
    kind: str = "note"
    content: str
    created_at: Optional[str] = None

def check_auth(authorization: str):
    if authorization != f"Bearer {API_TOKEN}":
        raise HTTPException(status_code=401, detail="Unauthorized")

@app.get("/health")
def health():
    return {"status": "ok"}

@app.post("/memories")
def add_memory(item: MemoryIn, authorization: str = Header(default="")):
    check_auth(authorization)
    with get_conn() as conn, conn.cursor() as cur:
        if item.created_at:
            cur.execute(
                "INSERT INTO memories (project, machine, kind, content, created_at) VALUES (%s, %s, %s, %s, %s) RETURNING id",
                (item.project, item.machine, item.kind, item.content, item.created_at)
            )
        else:
            cur.execute(
                "INSERT INTO memories (project, machine, kind, content) VALUES (%s, %s, %s, %s) RETURNING id",
                (item.project, item.machine, item.kind, item.content)
            )
        return {"status": "saved", "id": cur.fetchone()["id"]}

@app.get("/memories/recent")
def get_recent(project: str, limit: int = 10, authorization: str = Header(default="")):
    check_auth(authorization)
    with get_conn() as conn, conn.cursor() as cur:
        cur.execute(
            "SELECT machine, kind, content, created_at FROM memories WHERE project = %s ORDER BY created_at DESC LIMIT %s",
            (project, limit)
        )
        return cur.fetchall()

@app.get("/memories/search")
def search_memories(project: str, q: str, authorization: str = Header(default="")):
    check_auth(authorization)
    with get_conn() as conn, conn.cursor() as cur:
        cur.execute(
            "SELECT machine, kind, content, created_at FROM memories WHERE project = %s AND content ILIKE %s ORDER BY created_at DESC LIMIT 15",
            (project, f"%{q}%")
        )
        return cur.fetchall()
