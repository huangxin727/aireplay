import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { SessionMessageEntry, SessionSummary } from '../rpa/runtimeState.js';

export interface TransferRecordRow {
  id: number;
  sessionId: string;
  title: string;
  targetGroup: string;
  handoffReason?: string;
  handoffSummary?: string;
  diagnosis?: string;
  lastVisitorText?: string;
  transferredAt: number;
  adoptedToKb: boolean;
  adoptedAt?: number;
  messages: SessionMessageEntry[];
}

export interface ArchiveStats {
  enabled: boolean;
  dbPath: string;
  totalSessions: number;
  transferredSessions: number;
  adoptedSessions: number;
  transferRecords: number;
}

const MAX_STORED_MESSAGES = 60;
const MAX_STORED_SESSIONS = 1000;
const MAX_STORED_TRANSFERS = 2000;

const SCHEMA_SQL = `
  PRAGMA journal_mode = DELETE;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 3000;

  CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    last_visitor_text TEXT,
    last_reply_text TEXT,
    last_source TEXT,
    handoff_reason TEXT,
    handoff_summary TEXT,
    transferred_to TEXT,
    transferred_at INTEGER,
    diagnosis TEXT,
    ai_stage TEXT,
    ai_stage_detail TEXT,
    ai_stage_at INTEGER,
    reply_count INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    messages_json TEXT NOT NULL,
    adopted_to_kb INTEGER NOT NULL DEFAULT 0,
    adopted_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_status_updated ON sessions(status, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);

  CREATE TABLE IF NOT EXISTS transfer_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    title TEXT NOT NULL,
    target_group TEXT NOT NULL,
    handoff_reason TEXT,
    handoff_summary TEXT,
    diagnosis TEXT,
    last_visitor_text TEXT,
    messages_json TEXT NOT NULL,
    transferred_at INTEGER NOT NULL,
    adopted_to_kb INTEGER NOT NULL DEFAULT 0,
    adopted_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_transfers_time ON transfer_records(transferred_at DESC);
  CREATE INDEX IF NOT EXISTS idx_transfers_session ON transfer_records(session_id);
`;

function sanitizeMessagesForDb(messages: SessionMessageEntry[]): SessionMessageEntry[] {
  return messages.slice(-MAX_STORED_MESSAGES).map((m) => ({
    ...m,
    // 不把大体积 base64 DataURL 写进 SQLite，保留七鱼原图 URL 即可大幅节省磁盘与内存
    images: m.images?.filter((img) => !img.startsWith('data:')),
  }));
}

function parseMessagesJson(raw: unknown): SessionMessageEntry[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    // 兼容旧版把上传回执拼进正文的存档。仅合并有发送凭据、紧邻且内容相同的七鱼回读。
    const messages: SessionMessageEntry[] = [];
    for (let i = 0; i < parsed.length; i++) {
      const m: SessionMessageEntry = parsed[i];
      messages.push(m);
      if (m.role !== 'ai' || !m.evidence?.expectedImages) continue;
      const status = `截图上传确认 ${m.evidence.sentImages}/${m.evidence.expectedImages}`;
      const suffix = ` [${status}]`;
      if (!m.text.endsWith(suffix) || m.meta?.includes(status)) continue;
      m.text = m.text.slice(0, -suffix.length);
      m.meta = [m.meta, status].filter(Boolean).join(' · ');
      const echo: SessionMessageEntry | undefined = parsed[i + 1];
      if (!m.messageId && echo?.role === 'ai' && echo.meta === 'AI 回复' && !echo.evidence &&
          !echo.images?.length && echo.time >= m.time && echo.time - m.time <= 60_000 &&
          echo.text.replace(/\s/g, '') === m.text.replace(/\s/g, '')) {
        m.messageId = echo.messageId;
        i++;
      }
    }
    return messages;
  } catch {
    return [];
  }
}

/**
 * 基于 Node 22 内置 SQLite (node:sqlite) 的轻量本地数据库：
 * - 持久化控制台会话（尤其是「已转接」与「待人工接管」会话完整上下文、视觉诊断、转接摘要）
 * - 持久化不可变转接历史流水表 transfer_records，支持按关键词/沉淀状态检索与跨重启恢复
 * - 采用短连接按需落盘（单文件、无残留 -wal/-shm 锁文件），方便容器备份且不占用常驻内存
 */
export class SqliteSessionArchive {
  private DatabaseSyncCtor: (new (filename: string) => DatabaseSync) | null = null;
  private readonly dbPath: string;
  private readonly resolvedPath: string;
  private enabled = false;
  private writeCounter = 0;

  constructor(
    dbPath: string,
    private readonly onWarn?: (message: string) => void,
  ) {
    this.dbPath = dbPath.trim();
    this.resolvedPath = this.dbPath ? path.resolve(process.cwd(), this.dbPath) : '';
    if (!this.resolvedPath) return;

    try {
      fs.mkdirSync(path.dirname(this.resolvedPath), { recursive: true });
      const req = createRequire(import.meta.url);
      const sqliteMod = req('node:sqlite') as { DatabaseSync: new (filename: string) => DatabaseSync };
      this.DatabaseSyncCtor = sqliteMod.DatabaseSync;
      const db = new this.DatabaseSyncCtor(this.resolvedPath);
      try {
        db.exec(SCHEMA_SQL);
      } finally {
        db.close();
      }
      this.enabled = true;
    } catch (err) {
      this.enabled = false;
      this.DatabaseSyncCtor = null;
      this.onWarn?.(
        `SQLite 会话归档库初始化失败（已降级为内存模式）: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private withDb<T>(fn: (db: DatabaseSync) => T): T | undefined {
    if (!this.enabled || !this.DatabaseSyncCtor || !this.resolvedPath) return undefined;
    const db = new this.DatabaseSyncCtor(this.resolvedPath);
    try {
      db.exec('PRAGMA busy_timeout = 3000;');
      return fn(db);
    } finally {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  saveSession(session: SessionSummary): void {
    if (!this.enabled) return;
    try {
      this.withDb((db) => {
        this.upsertSessionRow(db, session);
        this.writeCounter += 1;
        if (this.writeCounter % 100 === 0) {
          this.pruneOldRows(db);
        }
      });
    } catch (err) {
      this.onWarn?.(`写入 SQLite 会话失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  recordTransfer(session: SessionSummary, targetGroup: string, transferredAt = Date.now()): void {
    if (!this.enabled) return;
    try {
      this.withDb((db) => {
        this.upsertSessionRow(db, session);
        const stmt = db.prepare(`
          INSERT INTO transfer_records (
            session_id, title, target_group, handoff_reason, handoff_summary,
            diagnosis, last_visitor_text, messages_json, transferred_at, adopted_to_kb, adopted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        stmt.run(
          session.sessionId,
          session.title || session.sessionId,
          targetGroup,
          session.handoffReason ?? null,
          session.handoffSummary ?? null,
          session.diagnosis ?? null,
          session.lastVisitorText ?? null,
          JSON.stringify(sanitizeMessagesForDb(session.messages || [])),
          transferredAt,
          session.adoptedToKb ? 1 : 0,
          session.adoptedAt ?? null,
        );
      });
    } catch (err) {
      this.onWarn?.(`写入 SQLite 转接流水失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  markAdoptedToKb(sessionId: string, adoptedAt = Date.now()): void {
    if (!this.enabled || !sessionId) return;
    try {
      this.withDb((db) => {
        db.prepare('UPDATE sessions SET adopted_to_kb = 1, adopted_at = COALESCE(adopted_at, ?) WHERE session_id = ?').run(
          adoptedAt,
          sessionId,
        );
        db.prepare(
          'UPDATE transfer_records SET adopted_to_kb = 1, adopted_at = COALESCE(adopted_at, ?) WHERE session_id = ?',
        ).run(adoptedAt, sessionId);
      });
    } catch (err) {
      this.onWarn?.(`更新 SQLite 沉淀状态失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * 服务重启时恢复持久化会话：
   * - 永久恢复「已转接」与「待人工接管」记录（供随时复盘与沉淀知识库）
   * - 最近 30 分钟内的「AI 托管中」会话一并恢复，避免刚重启丢上下文
   */
  loadRestorableSessions(options?: { limit?: number; recentAiWindowMs?: number; now?: number }): SessionSummary[] {
    if (!this.enabled) return [];
    const limit = Math.max(1, Math.min(500, options?.limit ?? 300));
    const now = options?.now ?? Date.now();
    const recentAiCutoff = now - (options?.recentAiWindowMs ?? 30 * 60 * 1000);
    try {
      return (
        this.withDb((db) => {
          const rows = db
            .prepare(
              `SELECT * FROM sessions
               WHERE status IN ('transferred', 'human', 'resolved') OR (status = 'ai' AND updated_at >= ?)
               ORDER BY updated_at DESC
               LIMIT ?`,
            )
            .all(recentAiCutoff, limit) as Array<Record<string, unknown>>;

          return rows.map((r) => ({
            sessionId: String(r.session_id),
            title: String(r.title || r.session_id),
            status:
              r.status === 'transferred' || r.status === 'human' || r.status === 'ai' || r.status === 'resolved'
                ? r.status
                : 'transferred',
            lastVisitorText: typeof r.last_visitor_text === 'string' ? r.last_visitor_text : undefined,
            lastReplyText: typeof r.last_reply_text === 'string' ? r.last_reply_text : undefined,
            lastSource: typeof r.last_source === 'string' ? r.last_source : undefined,
            handoffReason: typeof r.handoff_reason === 'string' ? r.handoff_reason : undefined,
            handoffSummary: typeof r.handoff_summary === 'string' ? r.handoff_summary : undefined,
            transferredTo: typeof r.transferred_to === 'string' ? r.transferred_to : undefined,
            transferredAt: typeof r.transferred_at === 'number' ? r.transferred_at : undefined,
            diagnosis: typeof r.diagnosis === 'string' ? r.diagnosis : undefined,
            aiStage: typeof r.ai_stage === 'string' ? (r.ai_stage as SessionSummary['aiStage']) : undefined,
            aiStageDetail: typeof r.ai_stage_detail === 'string' ? r.ai_stage_detail : undefined,
            aiStageAt: typeof r.ai_stage_at === 'number' ? r.ai_stage_at : undefined,
            replyCount: typeof r.reply_count === 'number' ? r.reply_count : 0,
            updatedAt: typeof r.updated_at === 'number' ? r.updated_at : Date.now(),
            messages: parseMessagesJson(r.messages_json),
            adoptedToKb: Number(r.adopted_to_kb || 0) === 1,
            adoptedAt: typeof r.adopted_at === 'number' ? r.adopted_at : undefined,
          }));
        }) ?? []
      );
    } catch (err) {
      this.onWarn?.(`读取 SQLite 历史会话失败: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  listTransferRecords(params?: {
    q?: string;
    adopted?: 'all' | 'pending' | 'done';
    page?: number;
    pageSize?: number;
  }): { total: number; page: number; pageSize: number; items: TransferRecordRow[] } {
    const page = Math.max(1, Math.floor(params?.page ?? 1));
    const pageSize = Math.max(1, Math.min(100, Math.floor(params?.pageSize ?? 20)));
    if (!this.enabled) {
      return { total: 0, page, pageSize, items: [] };
    }

    return (
      this.withDb((db) => {
        const where: string[] = [];
        const args: Array<string | number> = [];
        if (params?.adopted === 'pending') {
          where.push('adopted_to_kb = 0');
        } else if (params?.adopted === 'done') {
          where.push('adopted_to_kb = 1');
        }
        const q = (params?.q ?? '').trim();
        if (q) {
          const like = `%${q}%`;
          where.push(
            '(title LIKE ? OR session_id LIKE ? OR target_group LIKE ? OR handoff_reason LIKE ? OR handoff_summary LIKE ? OR diagnosis LIKE ? OR last_visitor_text LIKE ?)',
          );
          args.push(like, like, like, like, like, like, like);
        }

        const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
        const countRow = db
          .prepare(`SELECT COUNT(*) AS cnt FROM transfer_records ${whereSql}`)
          .get(...args) as { cnt?: number } | undefined;
        const total = Number(countRow?.cnt ?? 0);
        const offset = (page - 1) * pageSize;

        const rows = db
          .prepare(`SELECT * FROM transfer_records ${whereSql} ORDER BY transferred_at DESC, id DESC LIMIT ? OFFSET ?`)
          .all(...args, pageSize, offset) as Array<Record<string, unknown>>;

        return {
          total,
          page,
          pageSize,
          items: rows.map((r) => ({
            id: Number(r.id),
            sessionId: String(r.session_id),
            title: String(r.title || r.session_id),
            targetGroup: String(r.target_group || ''),
            handoffReason: typeof r.handoff_reason === 'string' ? r.handoff_reason : undefined,
            handoffSummary: typeof r.handoff_summary === 'string' ? r.handoff_summary : undefined,
            diagnosis: typeof r.diagnosis === 'string' ? r.diagnosis : undefined,
            lastVisitorText: typeof r.last_visitor_text === 'string' ? r.last_visitor_text : undefined,
            transferredAt: Number(r.transferred_at || 0),
            adoptedToKb: Number(r.adopted_to_kb || 0) === 1,
            adoptedAt: typeof r.adopted_at === 'number' ? r.adopted_at : undefined,
            messages: parseMessagesJson(r.messages_json),
          })),
        };
      }) ?? { total: 0, page, pageSize, items: [] }
    );
  }

  getStats(): ArchiveStats {
    if (!this.enabled) {
      return {
        enabled: false,
        dbPath: this.dbPath,
        totalSessions: 0,
        transferredSessions: 0,
        adoptedSessions: 0,
        transferRecords: 0,
      };
    }
    try {
      return (
        this.withDb((db) => {
          const s = db
            .prepare(
              `SELECT
                COUNT(*) AS total,
                SUM(CASE WHEN status = 'transferred' THEN 1 ELSE 0 END) AS transferred,
                SUM(CASE WHEN adopted_to_kb = 1 THEN 1 ELSE 0 END) AS adopted
               FROM sessions`,
            )
            .get() as { total?: number; transferred?: number; adopted?: number } | undefined;
          const t = db.prepare('SELECT COUNT(*) AS cnt FROM transfer_records').get() as
            | { cnt?: number }
            | undefined;
          return {
            enabled: true,
            dbPath: this.dbPath,
            totalSessions: Number(s?.total ?? 0),
            transferredSessions: Number(s?.transferred ?? 0),
            adoptedSessions: Number(s?.adopted ?? 0),
            transferRecords: Number(t?.cnt ?? 0),
          };
        }) ?? {
          enabled: false,
          dbPath: this.dbPath,
          totalSessions: 0,
          transferredSessions: 0,
          adoptedSessions: 0,
          transferRecords: 0,
        }
      );
    } catch {
      return {
        enabled: false,
        dbPath: this.dbPath,
        totalSessions: 0,
        transferredSessions: 0,
        adoptedSessions: 0,
        transferRecords: 0,
      };
    }
  }

  close(): void {
    this.enabled = false;
  }

  private upsertSessionRow(db: DatabaseSync, session: SessionSummary): void {
    const stmt = db.prepare(`
      INSERT INTO sessions (
        session_id, title, status, last_visitor_text, last_reply_text, last_source,
        handoff_reason, handoff_summary, transferred_to, transferred_at,
        diagnosis, ai_stage, ai_stage_detail, ai_stage_at,
        reply_count, updated_at, messages_json, adopted_to_kb, adopted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        title = excluded.title,
        status = excluded.status,
        last_visitor_text = excluded.last_visitor_text,
        last_reply_text = excluded.last_reply_text,
        last_source = excluded.last_source,
        handoff_reason = excluded.handoff_reason,
        handoff_summary = excluded.handoff_summary,
        transferred_to = excluded.transferred_to,
        transferred_at = excluded.transferred_at,
        diagnosis = excluded.diagnosis,
        ai_stage = excluded.ai_stage,
        ai_stage_detail = excluded.ai_stage_detail,
        ai_stage_at = excluded.ai_stage_at,
        reply_count = excluded.reply_count,
        updated_at = excluded.updated_at,
        messages_json = excluded.messages_json,
        adopted_to_kb = CASE WHEN sessions.adopted_to_kb = 1 THEN 1 ELSE excluded.adopted_to_kb END,
        adopted_at = COALESCE(sessions.adopted_at, excluded.adopted_at)
    `);
    stmt.run(
      session.sessionId,
      session.title || session.sessionId,
      session.status,
      session.lastVisitorText ?? null,
      session.lastReplyText ?? null,
      session.lastSource ?? null,
      session.handoffReason ?? null,
      session.handoffSummary ?? null,
      session.transferredTo ?? null,
      session.transferredAt ?? null,
      session.diagnosis ?? null,
      session.aiStage ?? null,
      session.aiStageDetail ?? null,
      session.aiStageAt ?? null,
      session.replyCount ?? 0,
      session.updatedAt || Date.now(),
      JSON.stringify(sanitizeMessagesForDb(session.messages || [])),
      session.adoptedToKb ? 1 : 0,
      session.adoptedAt ?? null,
    );
  }

  private pruneOldRows(db: DatabaseSync): void {
    try {
      db.prepare(
        `DELETE FROM sessions WHERE session_id NOT IN (
           SELECT session_id FROM sessions ORDER BY updated_at DESC LIMIT ?
         )`,
      ).run(MAX_STORED_SESSIONS);
      db.prepare(
        `DELETE FROM transfer_records WHERE id NOT IN (
           SELECT id FROM transfer_records ORDER BY transferred_at DESC, id DESC LIMIT ?
         )`,
      ).run(MAX_STORED_TRANSFERS);
    } catch {
      // ignore prune error
    }
  }
}
