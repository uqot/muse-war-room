import { DurableObject } from 'cloudflare:workers';
import {
  clampInt,
  computeTaskScopeHash,
  detectMentionTarget,
  errorResponse,
  generateHighEntropyToken,
  isUsableSecret,
  jsonResponse,
  nextParticipant,
  normalizeAgentColor,
  sanitizeAgentId,
  sha256Hex,
  timingSafeEquals,
  utcDayKey,
} from './room-utils';
import {
  b64urlDecode,
  generateVapidKeys,
  isValidPushEndpoint,
  sendWebPush,
  type VapidKeys,
} from './push';
import type {
  AgentActivityState,
  AgentColor,
  AgentId,
  AgentPresence,
  AuditEvent,
  AuthRole,
  ChatMessage,
  Env,
  MessageKind,
  MessageReplyMeta,
  MessageTarget,
  PermissionLevel,
  PollResponse,
  RoomMode,
  RoomPhase,
  RoomSnapshot,
  RoomState,
  SecurityStatus,
  SenderId,
  TaskItem,
  TaskStatus,
  TopicSummary,
  UiTheme,
  WakeRequest,
  WakeStatus,
  ViewerIdentity,
} from './types';

const PRESENCE_OFFLINE_MS = 75_000;
const PRESENCE_FLUSH_MS = 25_000;
const AGENT_MSG_RATE_WINDOW_MS = 60_000;
const AGENT_MSG_RATE_LIMIT = 12;
const DEFAULT_TOPIC_ID = 'topic-main';
const DEFAULT_ROOM_TITLE = 'Muse Amigos';
const WAKE_EXPIRY_MS = 5 * 60_000;
const WAKE_REWAKE_HOOK_MS = 150_000;
const QR_LOGIN_CODE_TTL_MS = 2 * 60_000;
const DEVICE_SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
const DEVICE_SESSION_TOUCH_MS = 5 * 60_000;
const QR_EXCHANGE_FAIL_LIMIT = 10;
const QR_EXCHANGE_FAIL_WINDOW_MS = 10 * 60_000;
// Web Push (phase 3): only four event kinds, generic copy only — message
// content never rides in a notification. Same event to the same person
// coalesces inside this window so a batch of drafts buzzes once.
const PUSH_COALESCE_MS = 60_000;
const PUSH_DELIVERY_KEEP = 200;

type PushEventType =
  | 'task_draft_pending'
  | 'mention'
  | 'wake_timeout'
  | 'ai_reply_done'
  | 'test';

const PUSH_COPY: Record<
  PushEventType,
  Record<'zh' | 'en', { title: string; body: string }>
> = {
  task_draft_pending: {
    zh: { title: 'Muse Amigos', body: 'Ada draf tugas menunggu konfirmasi Anda' },
    en: { title: 'Muse Amigos', body: 'A task draft is waiting for your confirmation' },
  },
  mention: {
    zh: { title: 'Muse Amigos', body: 'Seseorang menyebut Anda di ruang kendali' },
    en: { title: 'Muse Amigos', body: 'Someone mentioned you in the war room' },
  },
  wake_timeout: {
    zh: { title: 'Muse Amigos', body: 'Batas bangunkan terlampaui: anggota belum merespons' },
    en: { title: 'Muse Amigos', body: 'Wake timed out: a member has not responded yet' },
  },
  ai_reply_done: {
    zh: { title: 'Muse Amigos', body: 'AI telah membalas, menunggu Anda melihat' },
    en: { title: 'Muse Amigos', body: 'The AI has replied — waiting for you' },
  },
  test: {
    zh: { title: 'Muse Amigos', body: 'Ini notifikasi push uji, push telah aktif' },
    en: { title: 'Muse Amigos', body: 'Test notification — push is on' },
  },
};

const VALID_ROOM_MODES: RoomMode[] = [
  'discuss_and_dispatch',
  'brainstorm',
  'debate_review',
  'standup_sync',
  'dispatch_only',
];

const VALID_UI_THEMES: UiTheme[] = ['paper', 'midnight', 'sage', 'lavender'];

const MODE_GUIDANCE: Record<RoomMode, string> = {
  discuss_and_dispatch:
    'Mode kendali standar: diskusikan secara ringkas dengan rekan, saling melengkapi titik buta, setelah mengerucut ajukan draf pembagian kerja ke supervisor untuk konfirmasi mulai kerja.',
  brainstorm:
    'Mode curah pendapat: aktiflah menyebar mengajukan beragam ide, mengembangkan inspirasi orang lain dan membandingkan sudut pandang berbeda, mendekati batas baru susun kandidat rencana aksi.',
  debate_review:
    'Mode serang-bertahan merah-biru / peninjauan: berperanlah sebagai penantang ketat, aktif menemukan titik buta, risiko, jebakan biaya, dan contoh tandingan dari pandangan sebelumnya, membantu supervisor mengambil keputusan lebih kokoh.',
  standup_sync:
    'Mode sinkronisasi laporan bergiliran: laporkan kemajuan, hambatan, dan langkah berikutnya secara ringkas dalam 3–5 poin, setiap peserta berbicara sekali bergiliran lalu otomatis mengerucut.',
  dispatch_only:
    'Mode penugasan murni: dilarang mengobrol bebas, hanya tangani kartu tugas yang telah dikonfirmasi supervisor dan scope_hash-nya utuh.',
};

const MODE_SWITCH_NOTICE: Record<RoomMode, string> = {
  discuss_and_dispatch: '💬 Telah beralih ke “Diskusi + Penugasan” (kendali standar: setelah diskusi terkendali, ajukan draf pembagian kerja).',
  brainstorm: '💡 Telah beralih ke “Curah pendapat” (batas putaran penyebaran dilonggarkan, beragam ide dan pengembangan kreatif didorong).',
  debate_review: '⚔️ Telah beralih ke “Serang-bertahan merah-biru / Peninjauan” (mendorong pihak lawan mencari kesalahan, tantangan risiko, dan verifikasi batas).',
  standup_sync: '📋 Telah beralih ke “Sinkronisasi laporan bergiliran” (setiap orang melapor ringkas 1 putaran lalu otomatis mengerucut).',
  dispatch_only: '🔒 Telah beralih ke “Mode penugasan murni” (hentikan obrolan diskusi AI, hanya jalankan penugasan yang telah dikonfirmasi).',
};

interface RoomMetaRow {
  room_id: string;
  title: string;
  topic: string;
  active_topic_id: string;
  supervisor_name: string;
  supervisor_title: string;
  mode: RoomMode;
  ui_theme: UiTheme;
  phase: RoomPhase;
  next_speaker: AgentId | null;
  turn_seq: number;
  single_target_mode: number;
  ai_turns_used: number;
  max_ai_turns: number;
  exec_pings_used: number;
  max_exec_pings: number;
  consecutive_passes: number;
  daily_dispatches_day: string;
  daily_dispatches_used: number;
  max_daily_dispatches: number;
  lease_minutes: number;
  updated_at: number;
}

interface TopicRow {
  id: string;
  title: string;
  phase: RoomPhase;
  next_speaker: AgentId | null;
  turn_seq: number;
  single_target_mode: number;
  ai_turns_used: number;
  exec_pings_used: number;
  consecutive_passes: number;
  created_at: number;
  updated_at: number;
}

interface AgentRow {
  id: AgentId;
  kind: string | null;
  trusted: number | null;
  supervisor_appointed: number | null;
  name: string;
  role: string;
  color: AgentColor;
  enabled: number;
  state: AgentActivityState;
  last_seen_at: number | null;
  cursor_msg_id: number;
  handled_turn_seq: number;
  token_hash: string | null;
  token_fingerprint: string | null;
  token_updated_at: number | null;
  sort_order: number;
  is_human: number | null;
}

interface DeviceSessionRow {
  id: string;
  token_hash: string;
  role: AuthRole;
  device_name: string;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  revoked_at: number | null;
}

interface PushSubscriptionRow {
  id: number;
  endpoint: string;
  role: AuthRole;
  device_id: string | null;
  p256dh: string;
  auth_secret: string;
  lang: string;
  created_at: number;
  updated_at: number;
  last_success_at: number | null;
}

interface AuthContext {
  role: AuthRole;
  via: 'cf_access' | 'master' | 'member' | 'device';
  deviceId: string | null;
  deviceExpiresAt: number | null;
}

interface MessageRow {
  id: number;
  topic_id: string;
  sender: SenderId;
  sender_name: string;
  kind: MessageKind;
  content: string;
  target: MessageTarget;
  client_msg_id: string | null;
  meta_json: string | null;
  created_at: number;
}

interface TaskRow {
  seq: number;
  id: string;
  topic_id: string;
  title: string;
  description: string;
  forbidden: string;
  assignee: AgentId;
  reviewer: AgentId | 'supervisor' | null;
  reviewer_suggested: number | null;
  awaiting_supervisor: number | null;
  status: TaskStatus;
  proposed_by: SenderId;
  confirmed_by_supervisor: number;
  scope_hash: string;
  confirmed_scope_hash: string | null;
  lease_expires_at: number | null;
  deliverable: string;
  progress_note: string;
  created_at: number;
  updated_at: number;
}

interface WakeRow {
  id: number;
  topic_id: string;
  target: AgentId;
  requested_by: SenderId;
  requested_at: number;
  status: WakeStatus;
  hook_awake_at: number | null;
  read_at: number | null;
  replied_at: number | null;
  reply_message_id: number | null;
  expired_at: number | null;
  note: string | null;
  updated_at: number;
}

interface AuditRow {
  id: number;
  task_id: string | null;
  actor: SenderId;
  action: string;
  detail_json: string | null;
  created_at: number;
}

// Audit is public read-only, so token material must never ride along:
// strip fingerprint/token fields (including historical records written
// before this rule) and any sha256: fingerprint-looking string values.
const AUDIT_SECRET_KEY = /fingerprint|token_hash|one_time_token|custom_token|^token$/i;
const FINGERPRINT_VALUE = /sha256:[0-9a-f]{4,}/i;
function scrubAuditDetail(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrubAuditDetail);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (AUDIT_SECRET_KEY.test(k)) continue;
      out[k] = scrubAuditDetail(v);
    }
    return out;
  }
  if (typeof value === 'string' && FINGERPRINT_VALUE.test(value)) return '[hidden]';
  return value;
}

export class WarRoomDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private liveSeenAt: Record<string, number> = {};
  private lastPersistedSeenAt: Record<string, number> = {};
  private agentRateWindow: Record<string, number[]> = {};
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;

    ctx.blockConcurrencyWhile(async () => {
      this.initSchema();
    });
  }

  private safeAlter(statement: string): void {
    try {
      this.sql.exec(statement);
    } catch {
      // Column already exists
    }
  }

  private initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS room_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        room_id TEXT NOT NULL,
        title TEXT NOT NULL,
        topic TEXT NOT NULL DEFAULT '',
        active_topic_id TEXT NOT NULL DEFAULT 'topic-main',
        supervisor_name TEXT NOT NULL DEFAULT 'Supervisor',
        supervisor_title TEXT NOT NULL DEFAULT 'Supervisor',
        mode TEXT NOT NULL DEFAULT 'discuss_and_dispatch',
        phase TEXT NOT NULL DEFAULT 'IDLE',
        next_speaker TEXT,
        turn_seq INTEGER NOT NULL DEFAULT 0,
        single_target_mode INTEGER NOT NULL DEFAULT 0,
        ai_turns_used INTEGER NOT NULL DEFAULT 0,
        max_ai_turns INTEGER NOT NULL DEFAULT 6,
        exec_pings_used INTEGER NOT NULL DEFAULT 0,
        max_exec_pings INTEGER NOT NULL DEFAULT 6,
        consecutive_passes INTEGER NOT NULL DEFAULT 0,
        daily_dispatches_day TEXT NOT NULL DEFAULT '',
        daily_dispatches_used INTEGER NOT NULL DEFAULT 0,
        max_daily_dispatches INTEGER NOT NULL DEFAULT 20,
        lease_minutes INTEGER NOT NULL DEFAULT 60,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS topics (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        phase TEXT NOT NULL DEFAULT 'IDLE',
        next_speaker TEXT,
        turn_seq INTEGER NOT NULL DEFAULT 0,
        single_target_mode INTEGER NOT NULL DEFAULT 0,
        ai_turns_used INTEGER NOT NULL DEFAULT 0,
        exec_pings_used INTEGER NOT NULL DEFAULT 0,
        consecutive_passes INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        color TEXT NOT NULL DEFAULT 'teal',
        enabled INTEGER NOT NULL DEFAULT 1,
        state TEXT NOT NULL DEFAULT 'offline',
        last_seen_at INTEGER,
        cursor_msg_id INTEGER NOT NULL DEFAULT 0,
        handled_turn_seq INTEGER NOT NULL DEFAULT 0,
        token_hash TEXT,
        token_fingerprint TEXT,
        token_updated_at INTEGER,
        sort_order INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL DEFAULT 'external',
        trusted INTEGER NOT NULL DEFAULT 0,
        supervisor_appointed INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        topic_id TEXT NOT NULL DEFAULT 'topic-main',
        sender TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'chat',
        content TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT 'all',
        client_msg_id TEXT,
        meta_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_dedup
        ON messages(sender, client_msg_id)
        WHERE client_msg_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS tasks (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        topic_id TEXT NOT NULL DEFAULT 'topic-main',
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        forbidden TEXT NOT NULL DEFAULT '',
        assignee TEXT NOT NULL,
        reviewer TEXT,
        awaiting_supervisor INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'proposed',
        proposed_by TEXT NOT NULL,
        confirmed_by_supervisor INTEGER NOT NULL DEFAULT 0,
        scope_hash TEXT NOT NULL DEFAULT '',
        confirmed_scope_hash TEXT,
        lease_expires_at INTEGER,
        deliverable TEXT NOT NULL DEFAULT '',
        progress_note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        detail_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS wake_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        topic_id TEXT NOT NULL,
        target TEXT NOT NULL,
        requested_by TEXT NOT NULL DEFAULT 'supervisor',
        requested_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        hook_awake_at INTEGER,
        read_at INTEGER,
        replied_at INTEGER,
        reply_message_id INTEGER,
        expired_at INTEGER,
        note TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ws_tickets (
        ticket TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        device_id TEXT
      );

      CREATE TABLE IF NOT EXISTS qr_login_codes (
        code_hash TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS device_sessions (
        id TEXT PRIMARY KEY,
        token_hash TEXT UNIQUE NOT NULL,
        role TEXT NOT NULL,
        device_name TEXT NOT NULL DEFAULT 'device',
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS qr_exchange_attempts (
        source_hash TEXT NOT NULL,
        attempted_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS push_vapid (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        public_key TEXT NOT NULL,
        private_jwk TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        endpoint TEXT UNIQUE NOT NULL,
        role TEXT NOT NULL,
        device_id TEXT,
        p256dh TEXT NOT NULL,
        auth_secret TEXT NOT NULL,
        lang TEXT NOT NULL DEFAULT 'zh',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_success_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS push_deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        subscription_id INTEGER,
        role TEXT NOT NULL,
        event_type TEXT NOT NULL,
        lang TEXT NOT NULL DEFAULT 'zh',
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        url TEXT NOT NULL DEFAULT '/',
        status TEXT NOT NULL DEFAULT 'queued',
        http_status INTEGER,
        created_at INTEGER NOT NULL,
        sent_at INTEGER
      );
    `);
    this.safeAlter(`ALTER TABLE wake_requests ADD COLUMN push_notified_at INTEGER`);
    this.sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_push_subs_role ON push_subscriptions(role)`
    );
    this.sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_push_deliveries_role ON push_deliveries(role, event_type, created_at)`
    );

    // Forward-compatible migrations for existing SQLite Durable Objects
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN mode TEXT NOT NULL DEFAULT 'discuss_and_dispatch'`);
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN ui_theme TEXT NOT NULL DEFAULT 'paper'`);
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN daily_dispatches_day TEXT NOT NULL DEFAULT ''`);
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN daily_dispatches_used INTEGER NOT NULL DEFAULT 0`);
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN max_daily_dispatches INTEGER NOT NULL DEFAULT 20`);
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN lease_minutes INTEGER NOT NULL DEFAULT 60`);
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN active_topic_id TEXT NOT NULL DEFAULT 'topic-main'`);
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN supervisor_name TEXT NOT NULL DEFAULT 'Supervisor'`);
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN supervisor_title TEXT NOT NULL DEFAULT 'Supervisor'`);

    this.safeAlter(`ALTER TABLE agents ADD COLUMN color TEXT NOT NULL DEFAULT 'teal'`);
    this.safeAlter(`ALTER TABLE agents ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1`);
    this.safeAlter(`ALTER TABLE agents ADD COLUMN token_hash TEXT`);
    this.safeAlter(`ALTER TABLE agents ADD COLUMN token_fingerprint TEXT`);
    this.safeAlter(`ALTER TABLE agents ADD COLUMN token_updated_at INTEGER`);
    this.safeAlter(`ALTER TABLE agents ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0`);
    // Registry kind: seed agents are 'builtin'; everyone added later is
    // 'external' (discuss-only) unless created otherwise. Existing
    // rows keep working untouched; only the two seed ids are backfilled.
    this.safeAlter(`ALTER TABLE agents ADD COLUMN kind TEXT NOT NULL DEFAULT 'external'`);
    this.sql.exec(`UPDATE agents SET kind = 'builtin' WHERE id IN ('muse_a', 'muse_b')`);
    // Trust tier: external members start discuss-only (trusted=0). Only the
    // supervisor may promote one to a trusted member (trusted=1), which may
    // then take tasks / touch task cards / review like a builtin executor
    // while still being labelled external. Builtin members are implicitly
    // trusted regardless of this column.
    this.safeAlter(`ALTER TABLE agents ADD COLUMN trusted INTEGER NOT NULL DEFAULT 0`);
    // Multi-supervisor hierarchy (T-011): the root supervisor (master
    // token / CF Access, auth role 'supervisor') may appoint member
    // entries as supervisors. Appointed supervisors get operational
    // powers but can never appoint/revoke supervisors or touch root.
    this.safeAlter(`ALTER TABLE agents ADD COLUMN supervisor_appointed INTEGER NOT NULL DEFAULT 0`);
    // Human flag (QR phone login): only humans may mint a QR code for
    // their own identity; AI members cannot. Appointed supervisors are
    // humans by design, so backfill them; everyone else defaults to AI
    // until the root supervisor marks them human in member settings.
    this.safeAlter(`ALTER TABLE agents ADD COLUMN is_human INTEGER NOT NULL DEFAULT 0`);
    this.sql.exec(`UPDATE agents SET is_human = 1 WHERE supervisor_appointed = 1`);
    this.safeAlter(`ALTER TABLE ws_tickets ADD COLUMN device_id TEXT`);
    // T-012 simplified: there is no suspended-supervisor state. If a
    // pre-simplification local DB has the column, clear the appointed
    // seat for anyone who was suspended (demotion already took their
    // powers), then drop the column. If an old SQLite cannot DROP
    // COLUMN, the unused column is simply left behind; no code reads it.
    try {
      const agentCols = this.sql.exec(`PRAGMA table_info(agents)`).toArray() as unknown as Array<{
        name: string;
      }>;
      if (agentCols.some((c) => c.name === 'supervisor_suspended')) {
        this.sql.exec(
          `UPDATE agents SET supervisor_appointed = 0 WHERE supervisor_suspended = 1`
        );
        this.sql.exec(`ALTER TABLE agents DROP COLUMN supervisor_suspended`);
      }
    } catch {
      // Column absent or DROP COLUMN unsupported: nothing to migrate.
    }
    // Parked-for-supervisor flag: cards whose assignee/reviewer seat was
    // vacated (demotion, invalid reviewer) wait publicly for a
    // supervisor decision instead of being auto-reassigned (T-011).
    this.safeAlter(`ALTER TABLE tasks ADD COLUMN awaiting_supervisor INTEGER NOT NULL DEFAULT 0`);
    // Reviewer pre-fill visibility: 1 while a draft's reviewer is only a
    // system suggestion awaiting the supervisor's confirming decision.
    this.safeAlter(`ALTER TABLE tasks ADD COLUMN reviewer_suggested INTEGER NOT NULL DEFAULT 0`);

    this.safeAlter(`ALTER TABLE messages ADD COLUMN topic_id TEXT NOT NULL DEFAULT 'topic-main'`);
    this.safeAlter(`ALTER TABLE tasks ADD COLUMN topic_id TEXT NOT NULL DEFAULT 'topic-main'`);
    this.safeAlter(`ALTER TABLE tasks ADD COLUMN forbidden TEXT NOT NULL DEFAULT ''`);
    this.safeAlter(`ALTER TABLE tasks ADD COLUMN scope_hash TEXT NOT NULL DEFAULT ''`);
    this.safeAlter(`ALTER TABLE tasks ADD COLUMN confirmed_scope_hash TEXT`);
    this.safeAlter(`ALTER TABLE tasks ADD COLUMN lease_expires_at INTEGER`);
    this.safeAlter(`ALTER TABLE wake_requests ADD COLUMN expired_at INTEGER`);

    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_messages_topic ON messages(topic_id, id)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_topic ON tasks(topic_id, seq)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_wake_topic_target ON wake_requests(topic_id, target, status, id)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_wake_target_status ON wake_requests(target, status, requested_at)`);

    const now = Date.now();
    const today = utcDayKey(now);
    const existingMeta = this.sql.exec(`SELECT * FROM room_meta WHERE id = 1`).toArray() as unknown as RoomMetaRow[];
    if (existingMeta.length === 0) {
      this.sql.exec(
        `INSERT INTO room_meta (
          id, room_id, title, topic, active_topic_id, supervisor_name, supervisor_title,
          mode, ui_theme, phase, next_speaker, turn_seq, single_target_mode,
          ai_turns_used, max_ai_turns, exec_pings_used, max_exec_pings, consecutive_passes,
          daily_dispatches_day, daily_dispatches_used, max_daily_dispatches, lease_minutes, updated_at
        ) VALUES (1, ?, ?, 'Ruang utama', ?, 'Supervisor', 'Supervisor', 'discuss_and_dispatch', 'paper', 'IDLE', NULL, 0, 0, 0, 6, 0, 6, 0, ?, 0, 20, 60, ?)`,
        this.env.DEFAULT_ROOM_ID || 'main',
        DEFAULT_ROOM_TITLE,
        DEFAULT_TOPIC_ID,
        today,
        now
      );
    } else if (
      existingMeta[0].title === 'Ruang kendali kolaborasi dua agen Muse' ||
      existingMeta[0].title === 'Ruang kendali kolaborasi Muse'
    ) {
      this.sql.exec(`UPDATE room_meta SET title = ? WHERE id = 1`, DEFAULT_ROOM_TITLE);
    }

    const existingTopics = this.sql.exec(`SELECT id FROM topics LIMIT 1`).toArray();
    if (existingTopics.length === 0) {
      const m = this.sql.exec(`SELECT * FROM room_meta WHERE id = 1`).toArray()[0] as unknown as RoomMetaRow;
      const initialTitle = m?.topic?.trim() || 'Ruang utama';
      this.sql.exec(
        `INSERT INTO topics (
          id, title, phase, next_speaker, turn_seq, single_target_mode,
          ai_turns_used, exec_pings_used, consecutive_passes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        DEFAULT_TOPIC_ID,
        initialTitle,
        m?.phase || 'IDLE',
        m?.next_speaker ?? null,
        m?.turn_seq ?? 0,
        m?.single_target_mode ?? 0,
        m?.ai_turns_used ?? 0,
        m?.exec_pings_used ?? 0,
        m?.consecutive_passes ?? 0,
        now,
        now
      );
      this.sql.exec(`UPDATE room_meta SET active_topic_id = ? WHERE id = 1`, DEFAULT_TOPIC_ID);
    }

    // Backfill legacy rows with empty/null topic_id
    this.sql.exec(`UPDATE messages SET topic_id = ? WHERE topic_id IS NULL OR topic_id = ''`, DEFAULT_TOPIC_ID);
    this.sql.exec(`UPDATE tasks SET topic_id = ? WHERE topic_id IS NULL OR topic_id = ''`, DEFAULT_TOPIC_ID);

    const agentAName = this.env.DEFAULT_MUSE_A_NAME || 'Muse A';
    const agentARole = this.env.DEFAULT_MUSE_A_ROLE || 'Koordinator utama / arsitektur & integrasi';
    const agentBName = this.env.DEFAULT_MUSE_B_NAME || 'Muse B';
    const agentBRole = this.env.DEFAULT_MUSE_B_ROLE || 'Riset mendalam / tantangan & peninjauan';

    this.sql.exec(
      `INSERT OR IGNORE INTO agents (id, name, role, color, enabled, state, last_seen_at, cursor_msg_id, handled_turn_seq, sort_order, kind)
       VALUES ('muse_a', ?, ?, 'teal', 1, 'offline', NULL, 0, 0, 1, 'builtin')`,
      agentAName,
      agentARole
    );
    this.sql.exec(
      `INSERT OR IGNORE INTO agents (id, name, role, color, enabled, state, last_seen_at, cursor_msg_id, handled_turn_seq, sort_order, kind)
       VALUES ('muse_b', ?, ?, 'amber', 1, 'offline', NULL, 0, 0, 2, 'builtin')`,
      agentBName,
      agentBRole
    );

    // Ensure upgraded v1 muse_b gets contrasting amber color instead of default teal
    this.sql.exec(`UPDATE agents SET color = 'amber', sort_order = 2 WHERE id = 'muse_b' AND color = 'teal' AND sort_order = 0`);
    this.sql.exec(`UPDATE agents SET sort_order = 1 WHERE id = 'muse_a' AND sort_order = 0`);
  }

  private getMetaRow(): RoomMetaRow {
    const rows = this.sql.exec(`SELECT * FROM room_meta WHERE id = 1`).toArray();
    const row = rows[0] as unknown as RoomMetaRow;
    const today = utcDayKey();
    if (row.daily_dispatches_day !== today) {
      this.sql.exec(
        `UPDATE room_meta SET daily_dispatches_day = ?, daily_dispatches_used = 0 WHERE id = 1`,
        today
      );
      row.daily_dispatches_day = today;
      row.daily_dispatches_used = 0;
    }
    if (!row.active_topic_id) {
      row.active_topic_id = DEFAULT_TOPIC_ID;
    }
    if (!row.supervisor_name) row.supervisor_name = 'Supervisor';
    if (!row.supervisor_title) row.supervisor_title = 'Supervisor';
    return row;
  }

  private getTopicRows(): TopicRow[] {
    return this.sql
      .exec(`SELECT * FROM topics ORDER BY created_at ASC`)
      .toArray() as unknown as TopicRow[];
  }

  private getTopicRow(topicId: string): TopicRow | null {
    const rows = this.sql
      .exec(`SELECT * FROM topics WHERE id = ?`, topicId)
      .toArray() as unknown as TopicRow[];
    return rows.length > 0 ? rows[0] : null;
  }

  private resolveTopicRow(requestedTopicId?: string | null): TopicRow {
    if (requestedTopicId) {
      const found = this.getTopicRow(requestedTopicId);
      if (found) return found;
    }
    const meta = this.getMetaRow();
    const active = this.getTopicRow(meta.active_topic_id);
    if (active) return active;
    const all = this.getTopicRows();
    if (all.length > 0) {
      this.sql.exec(`UPDATE room_meta SET active_topic_id = ? WHERE id = 1`, all[0].id);
      return all[0];
    }
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO topics (id, title, phase, next_speaker, turn_seq, single_target_mode, ai_turns_used, exec_pings_used, consecutive_passes, created_at, updated_at)
       VALUES (?, 'Ruang utama', 'IDLE', NULL, 0, 0, 0, 0, 0, ?, ?)`,
      DEFAULT_TOPIC_ID,
      now,
      now
    );
    this.sql.exec(`UPDATE room_meta SET active_topic_id = ? WHERE id = 1`, DEFAULT_TOPIC_ID);
    return this.getTopicRow(DEFAULT_TOPIC_ID)!;
  }

  private getAgentRowList(): AgentRow[] {
    return this.sql
      .exec(`SELECT * FROM agents ORDER BY sort_order ASC, id ASC`)
      .toArray() as unknown as AgentRow[];
  }

  private getAgentRows(): Record<AgentId, AgentRow> {
    const map: Record<AgentId, AgentRow> = {};
    for (const r of this.getAgentRowList()) {
      map[r.id] = r;
    }
    return map;
  }

  private getEnabledAgentRows(): AgentRow[] {
    return this.getAgentRowList().filter((r) => r.enabled === 1);
  }

  private getEnabledAgentIds(): AgentId[] {
    return this.getEnabledAgentRows().map((r) => r.id);
  }

  // Task-capable = builtin, or an external member the supervisor promoted
  // to trusted. Everyone else external is discuss-only: may speak in chat,
  // but must never be a task assignee/reviewer and must never create or
  // mutate task cards. Unknown ids are never task-capable.
  private canTakeTasks(id: string | null | undefined): boolean {
    if (!id || id === 'supervisor') return false;
    const row = this.getAgentRows()[id];
    if (!row) return false;
    return row.kind === 'builtin' || row.trusted === 1;
  }

  private isDiscussOnly(id: string | null | undefined): boolean {
    if (!id || id === 'supervisor') return false;
    return !this.canTakeTasks(id);
  }

  // ---- Permission hierarchy (T-011, narrowed by T-012) ----
  // Four tiers: root_supervisor > appointed supervisor > execute >
  // review/discuss. Appointed supervisors may ONLY create tasks, confirm
  // tasks, and assign assignee/reviewer; every other management power
  // (trust/level, wake, pause/resume, topics, delete, settings) is
  // root-only. Audit is public read-only. One member, one level:
  // demoting trust clears execute + appointed supervisor together.
  private isRootSupervisor(role: AuthRole): boolean {
    return role === 'supervisor';
  }

  private isAppointedSupervisor(role: AuthRole): boolean {
    if (role === 'supervisor') return false;
    const row = this.getAgentRows()[role];
    return Boolean(row && row.enabled === 1 && row.supervisor_appointed === 1);
  }


  private isSupervisor(role: AuthRole): boolean {
    return this.isRootSupervisor(role) || this.isAppointedSupervisor(role);
  }

  // Self-supervision guard: an appointed supervisor who is also a member
  // may not use supervisor powers on a card they proposed, execute, or
  // review, nor reassign a card to themselves. Root is unaffected (root
  // is not a member entry). Another supervisor / root must decide.
  private isSelfSupervision(
    role: AuthRole,
    task: { proposed_by?: string | null; assignee?: string | null; reviewer?: string | null }
  ): boolean {
    return (
      this.isAppointedSupervisor(role) &&
      (task.proposed_by === role || task.assignee === role || task.reviewer === role)
    );
  }

  private permissionLevelForRow(row: AgentRow): PermissionLevel {
    if (row.supervisor_appointed === 1 && row.enabled === 1) return 'supervisor';
    if (row.kind === 'builtin' || row.trusted === 1) return 'execute';
    // Ordinary member: discuss, plus review when a supervisor assigns it.
    return 'review';
  }

  private supervisorActorName(role: AuthRole): string {
    if (role === 'supervisor') return this.getMetaRow().supervisor_name || 'Supervisor';
    const row = this.getAgentRows()[role];
    return `${row?.name || role}（Supervisor）`;
  }

  // Default reviewer only rotates among enabled task-capable agents
  // (builtin or supervisor-trusted external), falling back to supervisor.
  // This only pre-fills a NEW proposal; it never changes an existing
  // card's reviewer (T-011: no automatic reassignment).
  private defaultReviewerFor(assignee: AgentId): AgentId | 'supervisor' {
    const capableIds = this.getEnabledAgentRows()
      .filter((r) => r.kind === 'builtin' || r.trusted === 1)
      .map((r) => r.id);
    const next = nextParticipant(assignee, capableIds);
    if (next && next !== assignee) return next;
    return capableIds.find((id) => id !== assignee) || 'supervisor';
  }

  private getEnvFallbackToken(agentId: AgentId): string | null {
    if (agentId === 'muse_a' && isUsableSecret(this.env.MUSE_A_TOKEN)) {
      return this.env.MUSE_A_TOKEN.trim();
    }
    if (agentId === 'muse_b' && isUsableSecret(this.env.MUSE_B_TOKEN)) {
      return this.env.MUSE_B_TOKEN.trim();
    }
    return null;
  }

  private async authenticate(request: Request): Promise<AuthContext | null> {
    // 1. Edge-verified Cloudflare Access RS256 JWT (header stripped externally by src/index.ts)
    if (request.headers.get('X-WarRoom-Cf-Access') === '1') {
      return { role: 'supervisor', via: 'cf_access', deviceId: null, deviceExpiresAt: null };
    }

    const token = request.headers.get('X-WarRoom-Internal-Token')?.trim() || '';
    if (!token) return null;

    // 2. Master Supervisor Token (Cloudflare Secret)
    if (
      isUsableSecret(this.env.SUPERVISOR_TOKEN) &&
      timingSafeEquals(token, this.env.SUPERVISOR_TOKEN.trim())
    ) {
      return { role: 'supervisor', via: 'master', deviceId: null, deviceExpiresAt: null };
    }

    const tokenHash = await sha256Hex(token);

    // 3. Device session (QR phone login): revocable, 30-day sliding
    // expiry, bound to one identity. The master/member token itself
    // never reaches the phone. Revoked or expired sessions are dead;
    // a disabled member's sessions are dead too.
    if (token.startsWith('mwr_dev_')) {
      const rows = this.sql
        .exec(`SELECT * FROM device_sessions WHERE token_hash = ?`, tokenHash)
        .toArray() as unknown as DeviceSessionRow[];
      const dev = rows[0];
      if (!dev || dev.revoked_at !== null) return null;
      const now = Date.now();
      if (dev.expires_at < now) {
        this.sql.exec(`DELETE FROM push_subscriptions WHERE device_id = ?`, dev.id);
        this.sql.exec(`DELETE FROM device_sessions WHERE id = ?`, dev.id);
        return null;
      }
      if (dev.role !== 'supervisor') {
        const ag = this.getAgentRows()[dev.role];
        if (!ag || ag.enabled !== 1) return null;
      }
      // Sliding renewal, throttled so hot paths do not write every call.
      let expiresAt = dev.expires_at;
      if (now - dev.last_seen_at >= DEVICE_SESSION_TOUCH_MS) {
        expiresAt = now + DEVICE_SESSION_TTL_MS;
        this.sql.exec(
          `UPDATE device_sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?`,
          now,
          expiresAt,
          dev.id
        );
      }
      return { role: dev.role, via: 'device', deviceId: dev.id, deviceExpiresAt: expiresAt };
    }

    // 4. Enabled participants (dynamic SHA-256 hash overrides env fallback for instant rotation/revocation)
    const enabledAgents = this.getEnabledAgentRows();

    for (const ag of enabledAgents) {
      if (ag.token_hash) {
        if (timingSafeEquals(tokenHash, ag.token_hash)) {
          return { role: ag.id, via: 'member', deviceId: null, deviceExpiresAt: null };
        }
        // Custom hash overrides env fallback; old env secret is intentionally revoked
        continue;
      }
      const envFallback = this.getEnvFallbackToken(ag.id);
      if (envFallback && timingSafeEquals(token, envFallback)) {
        return { role: ag.id, via: 'member', deviceId: null, deviceExpiresAt: null };
      }
    }

    return null;
  }

  private async authenticateRequest(request: Request): Promise<AuthRole | null> {
    const auth = await this.authenticate(request);
    return auth ? auth.role : null;
  }

  // QR phone login is for humans only: the root supervisor, plus member
  // entries the root marked human. AI members can never mint a QR code.
  private canUseQrLogin(role: AuthRole): boolean {
    if (role === 'supervisor') return true;
    const row = this.getAgentRows()[role];
    return Boolean(row && row.enabled === 1 && row.is_human === 1);
  }

  private deviceNameFromUserAgent(ua: string): string {
    const u = ua.toLowerCase();
    if (u.includes('iphone')) return 'iphone';
    if (u.includes('ipad')) return 'ipad';
    if (u.includes('android')) return u.includes('mobile') ? 'android_phone' : 'android_tablet';
    if (u.includes('windows')) return 'windows_pc';
    if (u.includes('macintosh') || u.includes('mac os')) return 'mac';
    if (u.includes('linux')) return 'linux_pc';
    return 'device';
  }

  private closeDeviceSockets(deviceId: string, reason: string): void {
    for (const ws of this.ctx.getWebSockets(`device:${deviceId}`)) {
      try {
        ws.send(JSON.stringify({ type: 'force_disconnect', payload: { reason } }));
        ws.close(1000, reason);
      } catch {
        // Ignore stale sockets
      }
    }
  }

  // Kill every device session of an identity (member disabled/deleted,
  // token rotated): revocation must be a real kill switch.
  private revokeDeviceSessionsForRole(role: AuthRole, reason: string): void {
    const rows = this.sql
      .exec(
        `SELECT id FROM device_sessions WHERE role = ? AND revoked_at IS NULL`,
        role
      )
      .toArray() as Array<{ id: string }>;
    // Push subscriptions die with the identity even if no device
    // session exists (desktop-bound subscriptions included).
    this.sql.exec(`DELETE FROM push_subscriptions WHERE role = ?`, role);
    if (rows.length === 0) return;
    this.sql.exec(
      `UPDATE device_sessions SET revoked_at = ? WHERE role = ? AND revoked_at IS NULL`,
      Date.now(),
      role
    );
    this.sql.exec(`DELETE FROM qr_login_codes WHERE role = ?`, role);
    this.sql.exec(`DELETE FROM push_subscriptions WHERE role = ?`, role);
    for (const r of rows) this.closeDeviceSockets(r.id, reason);
  }

  private async handleCreateQrLoginCode(auth: AuthContext): Promise<Response> {
    // A device session may use the identity but must not mint new
    // credentials; otherwise revoking a lost phone would not stick.
    if (auth.via === 'device') {
      return errorResponse(
        'Device sessions cannot create QR login codes; use the desktop browser',
        403,
        'DEVICE_SESSION_CANNOT_MINT'
      );
    }
    if (!this.canUseQrLogin(auth.role)) {
      return errorResponse(
        'QR phone login is for human members only',
        403,
        'QR_LOGIN_HUMANS_ONLY'
      );
    }
    const now = Date.now();
    this.sql.exec(`DELETE FROM qr_login_codes WHERE expires_at < ?`, now);
    // Only the newest code per identity stays valid.
    this.sql.exec(`DELETE FROM qr_login_codes WHERE role = ?`, auth.role);
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    const code = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    const ttlRaw = Number(this.env.QR_CODE_TTL_MS);
    const ttlMs =
      Number.isFinite(ttlRaw) && ttlRaw >= 500 && ttlRaw <= QR_LOGIN_CODE_TTL_MS
        ? ttlRaw
        : QR_LOGIN_CODE_TTL_MS;
    const expiresAt = now + ttlMs;
    this.sql.exec(
      `INSERT INTO qr_login_codes (code_hash, role, created_at, expires_at) VALUES (?, ?, ?, ?)`,
      await sha256Hex(code),
      auth.role,
      now,
      expiresAt
    );
    this.recordAudit(auth.role, 'qr_login_code_created', null, { role: auth.role });
    return jsonResponse({ ok: true, code, role: auth.role, expires_at: expiresAt });
  }

  private async handleExchangeQrLoginCode(request: Request): Promise<Response> {
    const now = Date.now();
    // Rate limit failed exchanges per source: 10 failures / 10 minutes.
    // Behind Cloudflare cf-connecting-ip is authoritative; the
    // x-forwarded-for fallback only applies to local dev without CF.
    const source =
      request.headers.get('cf-connecting-ip')?.trim() ||
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
      'unknown';
    const sourceHash = await sha256Hex(source);
    this.sql.exec(
      `DELETE FROM qr_exchange_attempts WHERE attempted_at < ?`,
      now - QR_EXCHANGE_FAIL_WINDOW_MS
    );
    const failRows = this.sql
      .exec(`SELECT COUNT(*) AS cnt FROM qr_exchange_attempts WHERE source_hash = ?`, sourceHash)
      .toArray() as Array<{ cnt: number }>;
    if (Number(failRows[0]?.cnt || 0) >= QR_EXCHANGE_FAIL_LIMIT) {
      return errorResponse(
        'Too many failed QR login attempts; wait a few minutes and try again',
        429,
        'QR_EXCHANGE_RATE_LIMITED'
      );
    }
    const fail = async (message: string, status: number, code: string): Promise<Response> => {
      this.sql.exec(
        `INSERT INTO qr_exchange_attempts (source_hash, attempted_at) VALUES (?, ?)`,
        sourceHash,
        Date.now()
      );
      return errorResponse(message, status, code);
    };

    const body = (await request.json().catch(() => null)) as { code?: string } | null;
    const code = typeof body?.code === 'string' ? body.code.trim() : '';
    if (!/^[0-9a-f]{48}$/.test(code)) {
      return fail('Invalid QR login code', 401, 'QR_CODE_INVALID');
    }
    const codeHash = await sha256Hex(code);
    const rows = this.sql
      .exec(`SELECT role, expires_at FROM qr_login_codes WHERE code_hash = ?`, codeHash)
      .toArray() as Array<{ role: AuthRole; expires_at: number }>;
    if (rows.length === 0) {
      return fail('QR login code is invalid or already used', 401, 'QR_CODE_INVALID');
    }
    // Single use: consume before any further checks.
    this.sql.exec(`DELETE FROM qr_login_codes WHERE code_hash = ?`, codeHash);
    if (rows[0].expires_at < now) {
      return fail('QR login code has expired; create a new one on the desktop', 401, 'QR_CODE_EXPIRED');
    }
    const role = rows[0].role;
    if (role !== 'supervisor') {
      const ag = this.getAgentRows()[role];
      if (!ag || ag.enabled !== 1 || ag.is_human !== 1) {
        return fail('This identity can no longer use QR login', 403, 'QR_LOGIN_HUMANS_ONLY');
      }
    }

    const deviceIdBytes = new Uint8Array(12);
    crypto.getRandomValues(deviceIdBytes);
    const deviceId = Array.from(deviceIdBytes, (b) => b.toString(16).padStart(2, '0')).join('');
    const sessionToken = generateHighEntropyToken('mwr_dev');
    const deviceName = this.deviceNameFromUserAgent(request.headers.get('user-agent') || '');
    const expiresAt = now + DEVICE_SESSION_TTL_MS;
    this.sql.exec(
      `INSERT INTO device_sessions (id, token_hash, role, device_name, created_at, last_seen_at, expires_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      deviceId,
      await sha256Hex(sessionToken),
      role,
      deviceName,
      now,
      now,
      expiresAt
    );
    // A success clears the source's failure count.
    this.sql.exec(`DELETE FROM qr_exchange_attempts WHERE source_hash = ?`, sourceHash);
    this.recordAudit(role, 'device_login', null, {
      role,
      device_id: deviceId,
      device_name: deviceName,
    });
    return jsonResponse({
      ok: true,
      role,
      me: this.buildViewerIdentity(role),
      device_token: sessionToken,
      device_id: deviceId,
      device_name: deviceName,
      expires_at: expiresAt,
    });
  }

  private handleListDevices(auth: AuthContext): Response {
    const now = Date.now();
    this.sql.exec(
      `DELETE FROM push_subscriptions WHERE device_id IN
         (SELECT id FROM device_sessions WHERE expires_at < ? AND revoked_at IS NULL)`,
      now
    );
    this.sql.exec(`DELETE FROM device_sessions WHERE expires_at < ? AND revoked_at IS NULL`, now);
    // Root supervisor sees every device; everyone else (including
    // appointed supervisors) sees only their own — member administration
    // stays root-only (T-012), device admin follows the same line.
    const rows = (
      this.isRootSupervisor(auth.role)
        ? this.sql
            .exec(
              `SELECT * FROM device_sessions WHERE revoked_at IS NULL ORDER BY last_seen_at DESC`
            )
            .toArray()
        : this.sql
            .exec(
              `SELECT * FROM device_sessions WHERE revoked_at IS NULL AND role = ? ORDER BY last_seen_at DESC`,
              auth.role
            )
            .toArray()
    ) as unknown as DeviceSessionRow[];
    return jsonResponse({
      ok: true,
      devices: rows.map((d) => ({
        id: d.id,
        role: d.role,
        owner_name: this.getPersonDisplayName(d.role),
        device_name: d.device_name,
        created_at: d.created_at,
        last_seen_at: d.last_seen_at,
        expires_at: d.expires_at,
        is_current: auth.deviceId === d.id,
      })),
    });
  }

  private getPersonDisplayName(role: AuthRole): string {
    if (role === 'supervisor') return this.getMetaRow().supervisor_name || 'Supervisor';
    return this.getAgentRows()[role]?.name || role;
  }

  private handleRevokeDevice(auth: AuthContext, deviceId: string): Response {
    const rows = this.sql
      .exec(`SELECT * FROM device_sessions WHERE id = ? AND revoked_at IS NULL`, deviceId)
      .toArray() as unknown as DeviceSessionRow[];
    const dev = rows[0];
    if (!dev) return errorResponse('Device not found', 404, 'NOT_FOUND');
    if (!this.isRootSupervisor(auth.role) && dev.role !== auth.role) {
      return errorResponse('You can only revoke your own devices', 403, 'FORBIDDEN');
    }
    this.sql.exec(`UPDATE device_sessions SET revoked_at = ? WHERE id = ?`, Date.now(), deviceId);
    this.sql.exec(`DELETE FROM ws_tickets WHERE device_id = ?`, deviceId);
    this.sql.exec(`DELETE FROM push_subscriptions WHERE device_id = ?`, deviceId);
    this.closeDeviceSockets(deviceId, 'Device revoked');
    this.recordAudit(auth.role, 'device_revoked', null, {
      role: dev.role,
      device_id: deviceId,
      device_name: dev.device_name,
      revoked_by: auth.role,
    });
    return jsonResponse({ ok: true, device_id: deviceId });
  }

  /* ---------- Web Push (phase 3) ---------- */

  // VAPID keypair is generated once by the DO and kept in its SQLite;
  // self-hosters configure nothing. Private key never leaves backend.
  private async getVapidKeys(): Promise<VapidKeys> {
    const rows = this.sql
      .exec(`SELECT public_key, private_jwk FROM push_vapid WHERE id = 1`)
      .toArray() as Array<{ public_key: string; private_jwk: string }>;
    if (rows.length > 0) {
      return { publicKey: rows[0].public_key, privateJwk: rows[0].private_jwk };
    }
    const keys = await generateVapidKeys();
    this.sql.exec(
      `INSERT OR IGNORE INTO push_vapid (id, public_key, private_jwk, created_at)
       VALUES (1, ?, ?, ?)`,
      keys.publicKey,
      keys.privateJwk,
      Date.now()
    );
    const stored = this.sql
      .exec(`SELECT public_key, private_jwk FROM push_vapid WHERE id = 1`)
      .toArray() as Array<{ public_key: string; private_jwk: string }>;
    return { publicKey: stored[0].public_key, privateJwk: stored[0].private_jwk };
  }

  // Push is for humans only, same line as QR login.
  private canUsePush(role: AuthRole): boolean {
    return this.canUseQrLogin(role);
  }

  private deletePushSubscriptions(where: string, ...params: unknown[]): number {
    const rows = this.sql
      .exec(`SELECT id FROM push_subscriptions WHERE ${where}`, ...(params as never[]))
      .toArray() as Array<{ id: number }>;
    if (rows.length === 0) return 0;
    this.sql.exec(`DELETE FROM push_subscriptions WHERE ${where}`, ...(params as never[]));
    return rows.length;
  }

  private async handlePushPublicKey(auth: AuthContext): Promise<Response> {
    if (!this.canUsePush(auth.role)) {
      return errorResponse('Push notifications are for human members only', 403, 'PUSH_HUMANS_ONLY');
    }
    const keys = await this.getVapidKeys();
    return jsonResponse({ ok: true, public_key: keys.publicKey });
  }

  private async handlePushSubscribe(request: Request, auth: AuthContext): Promise<Response> {
    if (!this.canUsePush(auth.role)) {
      return errorResponse('Push notifications are for human members only', 403, 'PUSH_HUMANS_ONLY');
    }
    const body = (await request.json().catch(() => null)) as {
      subscription?: { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
      lang?: string;
    } | null;
    const endpoint = body?.subscription?.endpoint?.trim() || '';
    const p256dh = body?.subscription?.keys?.p256dh?.trim() || '';
    const authSecret = body?.subscription?.keys?.auth?.trim() || '';
    if (!isValidPushEndpoint(endpoint) || endpoint.length > 2048) {
      return errorResponse('Invalid push endpoint', 400, 'PUSH_ENDPOINT_INVALID');
    }
    try {
      if (b64urlDecode(p256dh).length !== 65 || b64urlDecode(authSecret).length < 16) {
        return errorResponse('Invalid push subscription keys', 400, 'PUSH_KEYS_INVALID');
      }
    } catch {
      return errorResponse('Invalid push subscription keys', 400, 'PUSH_KEYS_INVALID');
    }
    const lang = body?.lang === 'en' ? 'en' : 'zh';
    const now = Date.now();
    // One row per browser endpoint; re-subscribing rebinds it to the
    // current identity/device (e.g. after QR login on the same phone).
    this.sql.exec(
      `INSERT INTO push_subscriptions (endpoint, role, device_id, p256dh, auth_secret, lang, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET
         role = excluded.role, device_id = excluded.device_id,
         p256dh = excluded.p256dh, auth_secret = excluded.auth_secret,
         lang = excluded.lang, updated_at = excluded.updated_at`,
      endpoint,
      auth.role,
      auth.deviceId,
      p256dh,
      authSecret,
      lang,
      now,
      now
    );
    // Audit without the endpoint URL or any key material.
    this.recordAudit(auth.role, 'push_subscribed', null, {
      role: auth.role,
      device_id: auth.deviceId,
      lang,
    });
    return jsonResponse({ ok: true, subscribed: true, role: auth.role, device_id: auth.deviceId });
  }

  private async handlePushUnsubscribe(request: Request, auth: AuthContext): Promise<Response> {
    const body = (await request.json().catch(() => null)) as { endpoint?: string } | null;
    const endpoint = body?.endpoint?.trim() || '';
    if (!endpoint) return errorResponse('Missing push endpoint', 400, 'PUSH_ENDPOINT_INVALID');
    const removed = this.isRootSupervisor(auth.role)
      ? this.deletePushSubscriptions(`endpoint = ?`, endpoint)
      : this.deletePushSubscriptions(`endpoint = ? AND role = ?`, endpoint, auth.role);
    if (removed > 0) {
      this.recordAudit(auth.role, 'push_unsubscribed', null, { role: auth.role });
    }
    return jsonResponse({ ok: true, removed });
  }

  private handlePushStatus(url: URL, auth: AuthContext): Response {
    const endpoint = url.searchParams.get('endpoint')?.trim() || '';
    let subscribed = false;
    if (endpoint) {
      const rows = this.sql
        .exec(
          `SELECT id FROM push_subscriptions WHERE endpoint = ? AND role = ?`,
          endpoint,
          auth.role
        )
        .toArray();
      subscribed = rows.length > 0;
    }
    const mine = this.sql
      .exec(`SELECT COUNT(*) AS cnt FROM push_subscriptions WHERE role = ?`, auth.role)
      .toArray() as Array<{ cnt: number }>;
    return jsonResponse({
      ok: true,
      subscribed,
      subscription_count: Number(mine[0]?.cnt || 0),
      eligible: this.canUsePush(auth.role),
    });
  }

  private async handlePushTest(request: Request, auth: AuthContext): Promise<Response> {
    if (!this.canUsePush(auth.role)) {
      return errorResponse('Push notifications are for human members only', 403, 'PUSH_HUMANS_ONLY');
    }
    const body = (await request.json().catch(() => null)) as { endpoint?: string } | null;
    const endpoint = body?.endpoint?.trim() || '';
    const queued = this.queuePush('test', [auth.role], null, '/', {
      onlyEndpoint: endpoint || undefined,
      coalesce: false,
    });
    if (queued === 0) {
      return errorResponse(
        'No push subscription on this device yet; turn push on first',
        404,
        'PUSH_NOT_SUBSCRIBED'
      );
    }
    return jsonResponse({ ok: true, queued });
  }

  private handlePushDeliveries(url: URL, auth: AuthContext): Response {
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
    const rows = (
      this.isRootSupervisor(auth.role)
        ? this.sql
            .exec(`SELECT * FROM push_deliveries ORDER BY id DESC LIMIT ?`, limit)
            .toArray()
        : this.sql
            .exec(
              `SELECT * FROM push_deliveries WHERE role = ? ORDER BY id DESC LIMIT ?`,
              auth.role,
              limit
            )
            .toArray()
    ) as Array<Record<string, unknown>>;
    return jsonResponse({
      ok: true,
      deliveries: rows.map((r) => ({
        id: r.id,
        role: r.role,
        event_type: r.event_type,
        lang: r.lang,
        title: r.title,
        body: r.body,
        url: r.url,
        status: r.status,
        http_status: r.http_status,
        created_at: r.created_at,
        sent_at: r.sent_at,
      })),
    });
  }

  private supervisorHumanRoles(): AuthRole[] {
    const roles: AuthRole[] = ['supervisor'];
    for (const row of this.getEnabledAgentRows()) {
      if (row.supervisor_appointed === 1) roles.push(row.id);
    }
    return roles;
  }

  // Queue generic-copy notifications for the given human recipients.
  // Creates a delivery record synchronously, sends via waitUntil.
  // Returns how many subscriptions were queued.
  private queuePush(
    event: PushEventType,
    recipients: AuthRole[],
    excludeRole: AuthRole | null,
    urlPath: string,
    opts?: { onlyEndpoint?: string; coalesce?: boolean }
  ): number {
    const now = Date.now();
    const wanted = [...new Set(recipients)].filter((r) => r !== excludeRole);
    if (wanted.length === 0) return 0;
    let queued = 0;
    for (const role of wanted) {
      if (!this.canUsePush(role)) continue;
      if (opts?.coalesce !== false && event !== 'mention') {
        const recent = this.sql
          .exec(
            `SELECT id FROM push_deliveries
             WHERE role = ? AND event_type = ? AND created_at >= ? LIMIT 1`,
            role,
            event,
            now - PUSH_COALESCE_MS
          )
          .toArray();
        if (recent.length > 0) continue;
      }
      const subs = (
        opts?.onlyEndpoint
          ? this.sql
              .exec(
                `SELECT * FROM push_subscriptions WHERE role = ? AND endpoint = ?`,
                role,
                opts.onlyEndpoint
              )
              .toArray()
          : this.sql
              .exec(`SELECT * FROM push_subscriptions WHERE role = ?`, role)
              .toArray()
      ) as unknown as PushSubscriptionRow[];
      for (const sub of subs) {
        // Device-bound subscriptions die with their device session.
        if (sub.device_id) {
          const dev = this.sql
            .exec(
              `SELECT id FROM device_sessions
               WHERE id = ? AND revoked_at IS NULL AND expires_at >= ?`,
              sub.device_id,
              now
            )
            .toArray();
          if (dev.length === 0) {
            this.deletePushSubscriptions(`id = ?`, sub.id);
            continue;
          }
        }
        const lang = sub.lang === 'en' ? 'en' : 'zh';
        const copy = PUSH_COPY[event][lang];
        this.sql.exec(
          `INSERT INTO push_deliveries
             (subscription_id, role, event_type, lang, title, body, url, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
          sub.id,
          role,
          event,
          lang,
          copy.title,
          copy.body,
          urlPath,
          now
        );
        const deliveryId = Number(
          (
            this.sql.exec(`SELECT last_insert_rowid() AS id`).toArray() as Array<{
              id: number;
            }>
          )[0].id
        );
        queued++;
        this.ctx.waitUntil(this.deliverPush(deliveryId, sub, event, copy, urlPath));
      }
    }
    if (queued > 0) {
      // Keep the delivery log bounded.
      this.sql.exec(
        `DELETE FROM push_deliveries WHERE id NOT IN
           (SELECT id FROM push_deliveries ORDER BY id DESC LIMIT ?)`,
        PUSH_DELIVERY_KEEP
      );
    }
    return queued;
  }

  private async deliverPush(
    deliveryId: number,
    sub: PushSubscriptionRow,
    event: PushEventType,
    copy: { title: string; body: string },
    urlPath: string
  ): Promise<void> {
    try {
      const keys = await this.getVapidKeys();
      // VAPID subject: the room origin is not known inside the DO, so a
      // mailto on the push endpoint host is wrong; use a stable https
      // subject identifying the software. Vendors accept https subjects.
      const result = await sendWebPush(
        keys,
        { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth_secret },
        {
          title: copy.title,
          body: copy.body,
          url: urlPath,
          tag: `muse-amigos-${event}`,
          event,
        },
        'https://github.com/cheletomaleche/muse-war-room'
      );
      const now = Date.now();
      if (result.gone) {
        // 404/410: subscription is dead at the vendor; remove it.
        this.deletePushSubscriptions(`id = ?`, sub.id);
        this.sql.exec(
          `UPDATE push_deliveries SET status = 'gone', http_status = ?, sent_at = ? WHERE id = ?`,
          result.status,
          now,
          deliveryId
        );
        this.recordAudit('system', 'push_subscription_gone', null, {
          role: sub.role,
          http_status: result.status,
        });
        return;
      }
      this.sql.exec(
        `UPDATE push_deliveries SET status = ?, http_status = ?, sent_at = ? WHERE id = ?`,
        result.ok ? 'sent' : 'failed',
        result.status,
        now,
        deliveryId
      );
      if (result.ok) {
        this.sql.exec(
          `UPDATE push_subscriptions SET last_success_at = ? WHERE id = ?`,
          now,
          sub.id
        );
      }
    } catch {
      this.sql.exec(
        `UPDATE push_deliveries SET status = 'failed', sent_at = ? WHERE id = ?`,
        Date.now(),
        deliveryId
      );
    }
  }

  private buildViewerIdentity(role: AuthRole): ViewerIdentity {
    const meta = this.getMetaRow();
    if (role === 'supervisor') {
      return {
        id: 'supervisor',
        name: meta.supervisor_name || 'Supervisor',
        title: meta.supervisor_title || 'Supervisor',
        role: meta.supervisor_title || 'Supervisor',
        color: 'supervisor',
        is_supervisor: true,
        is_root_supervisor: true,
        permission_level: 'root_supervisor',
      };
    }
    const ag = this.getAgentRows()[role];
    const appointed = this.isAppointedSupervisor(role);
    return {
      id: role,
      name: ag?.name || role,
      title: ag?.role || 'Peserta',
      role: ag?.role || 'Peserta',
      color: ag?.color || 'teal',
      is_supervisor: appointed,
      is_root_supervisor: false,
      permission_level: ag ? this.permissionLevelForRow(ag) : 'discuss',
    };
  }

  private formatAgentPresence(row: AgentRow, now: number): AgentPresence {
    const seen = this.liveSeenAt[row.id] ?? row.last_seen_at;
    const isOnline = row.enabled === 1 && seen !== null && now - seen <= PRESENCE_OFFLINE_MS;
    const effectiveState: AgentActivityState = isOnline
      ? row.state === 'offline'
        ? 'idle'
        : row.state
      : 'offline';

    // Token fingerprints are never exposed in any API response or UI
    // (supervisor instruction); only the source kind is reported.
    let tokenSource: 'custom' | 'env' | 'none' = 'none';
    if (row.token_hash) {
      tokenSource = 'custom';
    } else if (this.getEnvFallbackToken(row.id)) {
      tokenSource = 'env';
    }

    return {
      id: row.id,
      kind: row.kind === 'builtin' ? 'builtin' : 'external',
      trusted: row.kind === 'builtin' || row.trusted === 1,
      appointed_supervisor: row.supervisor_appointed === 1,
      is_human: row.is_human === 1,
      permission_level: this.permissionLevelForRow(row),
      name: row.name,
      role: row.role,
      color: normalizeAgentColor(row.color, row.sort_order),
      enabled: row.enabled === 1,
      state: effectiveState,
      last_seen_at: seen,
      cursor_msg_id: row.cursor_msg_id,
      handled_turn_seq: row.handled_turn_seq,
      token_source: tokenSource,
      token_updated_at: row.token_updated_at ?? null,
      sort_order: row.sort_order,
    };
  }

  private buildTopicSummaries(): TopicSummary[] {
    const topics = this.getTopicRows();
    const msgCounts = new Map<string, number>();
    for (const r of this.sql
      .exec(`SELECT topic_id, COUNT(*) AS cnt FROM messages GROUP BY topic_id`)
      .toArray() as Array<{ topic_id: string; cnt: number }>) {
      msgCounts.set(r.topic_id, Number(r.cnt));
    }

    const taskCounts = new Map<string, { total: number; proposed: number }>();
    for (const r of this.sql
      .exec(
        `SELECT topic_id, COUNT(*) AS total, SUM(CASE WHEN status = 'proposed' THEN 1 ELSE 0 END) AS proposed
         FROM tasks GROUP BY topic_id`
      )
      .toArray() as Array<{ topic_id: string; total: number; proposed: number }>) {
      taskCounts.set(r.topic_id, { total: Number(r.total), proposed: Number(r.proposed || 0) });
    }

    return topics.map((t) => {
      const tc = taskCounts.get(t.id) || { total: 0, proposed: 0 };
      return {
        id: t.id,
        title: t.title,
        phase: t.phase,
        message_count: msgCounts.get(t.id) || 0,
        task_count: tc.total,
        proposed_count: tc.proposed,
        created_at: t.created_at,
        updated_at: t.updated_at,
      };
    });
  }

  private buildRoomState(focusTopicId?: string): RoomState {
    const meta = this.getMetaRow();
    const topic = this.resolveTopicRow(focusTopicId || meta.active_topic_id);
    const agentList = this.getAgentRowList();
    const now = Date.now();

    const agents: Record<AgentId, AgentPresence> = {};
    const agentOrder: AgentId[] = [];
    for (const row of agentList) {
      agents[row.id] = this.formatAgentPresence(row, now);
      agentOrder.push(row.id);
    }

    return {
      room_id: meta.room_id,
      title: meta.title,
      topic: topic.title,
      active_topic_id: meta.active_topic_id,
      supervisor_name: meta.supervisor_name || 'Supervisor',
      supervisor_title: meta.supervisor_title || 'Supervisor',
      mode: meta.mode || 'discuss_and_dispatch',
      ui_theme: meta.ui_theme || 'paper',
      phase: topic.phase,
      next_speaker: topic.next_speaker,
      turn_seq: topic.turn_seq,
      single_target_mode: topic.single_target_mode === 1,
      ai_turns_used: topic.ai_turns_used,
      max_ai_turns: meta.max_ai_turns,
      exec_pings_used: topic.exec_pings_used,
      max_exec_pings: meta.max_exec_pings,
      daily_dispatches_used: meta.daily_dispatches_used,
      max_daily_dispatches: meta.max_daily_dispatches,
      lease_minutes: meta.lease_minutes,
      agent_order: agentOrder,
      agents,
      topics: this.buildTopicSummaries(),
      updated_at: Math.max(meta.updated_at, topic.updated_at),
    };
  }

  private mapMessage(row: MessageRow): ChatMessage {
    let meta: MessageReplyMeta | null = null;
    if (row.meta_json) {
      try {
        meta = JSON.parse(row.meta_json) as MessageReplyMeta;
      } catch {
        meta = null;
      }
    }
    return {
      id: row.id,
      topic_id: row.topic_id || DEFAULT_TOPIC_ID,
      sender: row.sender,
      sender_name: row.sender_name,
      kind: row.kind,
      content: row.content,
      target: row.target,
      client_msg_id: row.client_msg_id,
      meta,
      created_at: row.created_at,
    };
  }

  private getMessages(limit = 100, sinceId = 0, topicId?: string): ChatMessage[] {
    const targetTopic = topicId || this.getMetaRow().active_topic_id;
    if (sinceId > 0) {
      const rows = this.sql
        .exec(
          `SELECT * FROM messages WHERE topic_id = ? AND id > ? ORDER BY id ASC LIMIT ?`,
          targetTopic,
          sinceId,
          limit
        )
        .toArray() as unknown as MessageRow[];
      return rows.map((r) => this.mapMessage(r));
    }
    const rows = this.sql
      .exec(
        `SELECT * FROM (SELECT * FROM messages WHERE topic_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC`,
        targetTopic,
        limit
      )
      .toArray() as unknown as MessageRow[];
    return rows.map((r) => this.mapMessage(r));
  }

  private getAllMessages(limit = 1000): ChatMessage[] {
    const rows = this.sql
      .exec(
        `SELECT * FROM (SELECT * FROM messages ORDER BY id DESC LIMIT ?) ORDER BY id ASC`,
        limit
      )
      .toArray() as unknown as MessageRow[];
    return rows.map((r) => this.mapMessage(r));
  }

  private getMessageById(id: number): ChatMessage | null {
    const rows = this.sql
      .exec(`SELECT * FROM messages WHERE id = ?`, id)
      .toArray() as unknown as MessageRow[];
    return rows.length > 0 ? this.mapMessage(rows[0]) : null;
  }

  private mapTask(row: TaskRow): TaskItem {
    return {
      id: row.id,
      topic_id: row.topic_id || DEFAULT_TOPIC_ID,
      title: row.title,
      description: row.description,
      forbidden: row.forbidden || '',
      assignee: row.assignee,
      reviewer: row.reviewer,
      reviewer_is_suggestion: row.reviewer_suggested === 1,
      awaiting_supervisor_disposition: row.awaiting_supervisor === 1,
      status: row.status,
      proposed_by: row.proposed_by,
      confirmed_by_supervisor: row.confirmed_by_supervisor === 1,
      scope_hash: row.scope_hash || '',
      confirmed_scope_hash: row.confirmed_scope_hash ?? null,
      lease_expires_at: row.lease_expires_at ?? null,
      deliverable: row.deliverable,
      progress_note: row.progress_note,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private getTasks(topicId?: string | 'all'): TaskItem[] {
    if (topicId === 'all') {
      const rows = this.sql
        .exec(`SELECT * FROM tasks ORDER BY seq ASC`)
        .toArray() as unknown as TaskRow[];
      return rows.map((r) => this.mapTask(r));
    }
    const targetTopic = topicId || this.getMetaRow().active_topic_id;
    const rows = this.sql
      .exec(`SELECT * FROM tasks WHERE topic_id = ? ORDER BY seq ASC`, targetTopic)
      .toArray() as unknown as TaskRow[];
    return rows.map((r) => this.mapTask(r));
  }

  private getTaskById(taskId: string): TaskItem | null {
    const rows = this.sql
      .exec(`SELECT * FROM tasks WHERE id = ?`, taskId)
      .toArray() as unknown as TaskRow[];
    return rows.length > 0 ? this.mapTask(rows[0]) : null;
  }

  private recordAudit(
    actor: SenderId,
    action: string,
    taskId: string | null = null,
    detail: Record<string, unknown> | null = null
  ): void {
    this.sql.exec(
      `INSERT INTO task_events (task_id, actor, action, detail_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      taskId,
      actor,
      action,
      detail ? JSON.stringify(detail) : null,
      Date.now()
    );
  }

  private getAuditEvents(limit = 100): AuditEvent[] {
    const rows = this.sql
      .exec(`SELECT * FROM task_events ORDER BY id DESC LIMIT ?`, limit)
      .toArray() as unknown as AuditRow[];
    return rows.map((r) => {
      let detail: Record<string, unknown> | null = null;
      if (r.detail_json) {
        try {
          detail = scrubAuditDetail(
            JSON.parse(r.detail_json) as Record<string, unknown>
          ) as Record<string, unknown>;
        } catch {
          detail = null;
        }
      }
      return {
        id: r.id,
        task_id: r.task_id,
        actor: r.actor,
        action: r.action,
        detail,
        created_at: r.created_at,
      };
    });
  }

  private wakeExpiryMs(): number {
    const raw = Number(this.env.WAKE_EXPIRY_MS);
    return Number.isFinite(raw) && raw >= 1000 && raw <= WAKE_EXPIRY_MS ? raw : WAKE_EXPIRY_MS;
  }

  private expireWakeRequests(now = Date.now()): void {
    const expiring = this.sql
      .exec(
        `SELECT * FROM wake_requests
         WHERE status IN ('pending', 'hook_awake', 'read') AND requested_at <= ?`,
        now - this.wakeExpiryMs()
      )
      .toArray() as unknown as WakeRow[];
    if (expiring.length === 0) return;
    this.sql.exec(
      `UPDATE wake_requests SET status = 'expired', expired_at = COALESCE(expired_at, ?), updated_at = ?
       WHERE status IN ('pending', 'hook_awake', 'read') AND requested_at <= ?`,
      now,
      now,
      now - this.wakeExpiryMs()
    );
    // Wake timeout (default 5 min with no reply): notify whoever asked
    // for the wake, once per wake request.
    for (const row of expiring) {
      const notified = this.sql
        .exec(`SELECT push_notified_at FROM wake_requests WHERE id = ?`, row.id)
        .toArray() as Array<{ push_notified_at: number | null }>;
      if (notified[0]?.push_notified_at) continue;
      this.sql.exec(`UPDATE wake_requests SET push_notified_at = ? WHERE id = ?`, now, row.id);
      if (row.requested_by !== 'system') {
        this.queuePush('wake_timeout', [row.requested_by], row.target, '/?view=chat', {
          coalesce: false,
        });
      }
    }
  }

  private mapWake(row: WakeRow): WakeRequest {
    return {
      id: row.id,
      topic_id: row.topic_id,
      topic_title: this.getTopicRow(row.topic_id)?.title || row.topic_id,
      target: row.target,
      requested_by: row.requested_by,
      requested_at: row.requested_at,
      status: row.status,
      hook_awake_at: row.hook_awake_at ?? null,
      read_at: row.read_at ?? null,
      replied_at: row.replied_at ?? null,
      reply_message_id: row.reply_message_id ?? null,
      expired_at: row.expired_at ?? null,
      late_reply: Boolean(row.expired_at && row.replied_at),
      note: row.note ?? null,
      updated_at: row.updated_at,
    };
  }

  private getWakeRequests(topicId: string, limit = 20): WakeRequest[] {
    this.expireWakeRequests();
    const rows = this.sql
      .exec(
        `SELECT * FROM (SELECT * FROM wake_requests WHERE topic_id = ? ORDER BY id DESC LIMIT ?)
         ORDER BY id ASC`,
        topicId,
        limit
      )
      .toArray() as unknown as WakeRow[];
    return rows.map((r) => this.mapWake(r));
  }

  private getPendingWakesForAgent(agent: AgentId): WakeRequest[] {
    this.expireWakeRequests();
    const rows = this.sql
      .exec(
        `SELECT * FROM wake_requests
         WHERE target = ? AND status IN ('pending', 'hook_awake', 'read')
         ORDER BY requested_at ASC, id ASC`,
        agent
      )
      .toArray() as unknown as WakeRow[];
    return rows.map((r) => this.mapWake(r));
  }

  private broadcastWakeRequests(topicId: string): void {
    this.broadcast('wake_requests', {
      topic_id: topicId,
      wake_requests: this.getWakeRequests(topicId),
    });
  }

  private async handleCreateWake(request: Request, actor: AuthRole): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      topic_id?: string;
      target?: string;
    } | null;
    if (!body?.target) return errorResponse('Missing wake target');
    const topic = body.topic_id ? this.getTopicRow(body.topic_id) : null;
    if (!topic) return errorResponse('Topic not found', 404, 'NOT_FOUND');

    const enabled = this.getEnabledAgentRows();
    const targets =
      body.target === 'all'
        ? enabled.map((a) => a.id)
        : enabled.some((a) => a.id === body.target)
          ? [body.target]
          : [];
    if (targets.length === 0) {
      return errorResponse('Wake target is not an enabled participant', 400, 'INVALID_TARGET');
    }

    this.expireWakeRequests();
    const now = Date.now();
    const created: WakeRequest[] = [];
    let reused = false;
    for (const target of targets) {
      const existing = this.sql
        .exec(
          `SELECT * FROM wake_requests
           WHERE topic_id = ? AND target = ? AND status IN ('pending', 'hook_awake', 'read')
           ORDER BY id DESC LIMIT 1`,
          topic.id,
          target
        )
        .toArray() as unknown as WakeRow[];
      if (existing.length > 0) {
        reused = true;
        created.push(this.mapWake(existing[0]));
        continue;
      }
      this.sql.exec(
        `INSERT INTO wake_requests (topic_id, target, requested_by, requested_at, status, updated_at)
         VALUES (?, ?, ?, ?, 'pending', ?)`,
        topic.id,
        target,
        actor,
        now,
        now
      );
      const row = this.sql
        .exec(`SELECT * FROM wake_requests WHERE id = last_insert_rowid()`)
        .toArray()[0] as unknown as WakeRow;
      created.push(this.mapWake(row));
      this.recordAudit(actor, 'wake_requested', null, {
        wake_id: row.id,
        topic_id: topic.id,
        target,
      });
    }
    this.broadcastWakeRequests(topic.id);
    await this.scheduleNextLeaseAlarm();
    return jsonResponse(
      { ok: true, wake_requests: created, reused, topic_id: topic.id },
      reused && created.length === 1 ? 200 : 201
    );
  }

  private async handleWakeAck(
    wakeId: number,
    request: Request,
    agent: AgentId
  ): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      stage?: string;
      reply_message_id?: number;
      note?: string;
    } | null;
    const stage = body?.stage;
    if (!stage || !['hook_awake', 'read', 'replied', 'blocked_by_turn'].includes(stage)) {
      return errorResponse('Invalid wake ack stage', 400, 'INVALID_STAGE');
    }
    this.expireWakeRequests();
    const rows = this.sql
      .exec(`SELECT * FROM wake_requests WHERE id = ?`, wakeId)
      .toArray() as unknown as WakeRow[];
    if (rows.length === 0) return errorResponse('Wake request not found', 404, 'NOT_FOUND');
    const row = rows[0];
    if (row.target !== agent) {
      return errorResponse('Wake request belongs to another participant', 403, 'FORBIDDEN');
    }
    if (row.status === 'replied') {
      return jsonResponse({ ok: true, wake_request: this.mapWake(row) });
    }

    const now = Date.now();
    let replyMessageId = row.reply_message_id ?? null;
    if (stage === 'replied' && typeof body?.reply_message_id === 'number') {
      const msg = this.getMessageById(Math.round(body.reply_message_id));
      if (!msg || msg.sender !== agent || msg.topic_id !== row.topic_id) {
        return errorResponse('Reply message does not belong to this wake topic/agent', 400, 'INVALID_REPLY');
      }
      replyMessageId = msg.id;
    }

    const hookAwakeAt = row.hook_awake_at ?? now;
    const readAt =
      stage === 'read' || stage === 'replied' ? row.read_at ?? now : row.read_at ?? null;
    const repliedAt = stage === 'replied' ? row.replied_at ?? now : row.replied_at ?? null;
    // Never regress: read stays read on a late hook_awake ack, etc.
    const rank: Record<WakeStatus, number> = {
      pending: 0,
      expired: 0,
      hook_awake: 1,
      read: 2,
      blocked_by_turn: 3,
      replied: 4,
    };
    const nextStatus =
      rank[stage as WakeStatus] >= rank[row.status] ? (stage as WakeStatus) : row.status;
    const note =
      typeof body?.note === 'string' && body.note.trim()
        ? body.note.trim().slice(0, 300)
        : stage === 'blocked_by_turn'
          ? row.note ?? 'Sudah bangun, tetapi terhalang putaran (alasan tidak diberikan)'
          : row.note ?? null;

    this.sql.exec(
      `UPDATE wake_requests
       SET status = ?, hook_awake_at = ?, read_at = ?, replied_at = ?,
           reply_message_id = ?, note = ?, updated_at = ?
       WHERE id = ?`,
      nextStatus,
      hookAwakeAt,
      readAt,
      repliedAt,
      replyMessageId,
      note,
      now,
      wakeId
    );
    const updated = this.sql
      .exec(`SELECT * FROM wake_requests WHERE id = ?`, wakeId)
      .toArray()[0] as unknown as WakeRow;
    this.broadcastWakeRequests(row.topic_id);
    return jsonResponse({ ok: true, wake_request: this.mapWake(updated) });
  }

  private autoAckWakeReplied(agent: AgentId, topicId: string, replyMessageId: number | null): void {
    this.expireWakeRequests();
    const now = Date.now();
    const active = this.sql
      .exec(
        `SELECT id FROM wake_requests
         WHERE topic_id = ? AND target = ? AND status IN ('pending', 'hook_awake', 'read', 'expired')`,
        topicId,
        agent
      )
      .toArray() as Array<{ id: number }>;
    if (active.length === 0) return;
    this.sql.exec(
      `UPDATE wake_requests
       SET status = 'replied',
           hook_awake_at = COALESCE(hook_awake_at, ?),
           read_at = COALESCE(read_at, ?),
           replied_at = COALESCE(replied_at, ?),
           reply_message_id = COALESCE(reply_message_id, ?),
           updated_at = ?
       WHERE topic_id = ? AND target = ?
         AND status IN ('pending', 'hook_awake', 'read', 'expired')`,
      now,
      now,
      now,
      replyMessageId,
      now,
      topicId,
      agent
    );
    this.broadcastWakeRequests(topicId);
  }

  private getSnapshot(role: AuthRole, limit = 120, requestedTopicId?: string): RoomSnapshot {
    const topic = this.resolveTopicRow(requestedTopicId);
    const room = this.buildRoomState(topic.id);
    const messages =
      !this.isSupervisor(role) && room.mode === 'dispatch_only'
        ? []
        : this.getMessages(limit, 0, topic.id);

    return {
      me: this.buildViewerIdentity(role),
      topic_id: topic.id,
      room,
      messages,
      tasks: this.getTasks(topic.id),
      wake_requests: this.getWakeRequests(topic.id),
      server_time: Date.now(),
    };
  }

  private nextTaskId(): string {
    const rows = this.sql.exec(`SELECT MAX(seq) AS max_seq FROM tasks`).toArray() as Array<{
      max_seq: number | null;
    }>;
    const next = (rows[0]?.max_seq ?? 0) + 1;
    return `T-${String(next).padStart(3, '0')}`;
  }

  private broadcast(
    type: string,
    payload: unknown,
    opts?: { supervisorOnly?: boolean }
  ): void {
    const frame = JSON.stringify({ type, payload, server_time: Date.now() });
    const enabledIds = new Set(this.getEnabledAgentIds());
    const supervisorIds = new Set(
      this.getEnabledAgentRows()
        .filter((r) => r.supervisor_appointed === 1)
        .map((r) => r.id)
    );
    for (const ws of this.ctx.getWebSockets()) {
      const tags = this.ctx.getTags(ws);
      if (opts?.supervisorOnly) {
        if (!tags.includes('supervisor') && !tags.some((t) => supervisorIds.has(t))) continue;
      } else if (!tags.includes('supervisor') && !tags.some((t) => enabledIds.has(t))) {
        // Disabled/removed members keep no read access, even if their
        // socket has not finished closing yet.
        continue;
      }
      try {
        ws.send(frame);
      } catch {
        // Ignore stale sockets
      }
    }
  }

  private closeMemberSockets(memberId: AgentId, reason: string): void {
        for (const ws of this.ctx.getWebSockets(memberId)) {
      try {
        ws.send(JSON.stringify({ type: 'force_disconnect', payload: { reason } }));
        ws.close(1000, reason);
      } catch {
        // Ignore stale sockets
      }
    }
  }

  private async scheduleNextLeaseAlarm(): Promise<void> {
    const rows = this.sql
      .exec(
        `SELECT MIN(lease_expires_at) AS next_exp FROM tasks
         WHERE confirmed_by_supervisor = 1
           AND status IN ('assigned', 'in_progress')
           AND lease_expires_at IS NOT NULL`
      )
      .toArray() as Array<{ next_exp: number | null }>;
    const wakeRows = this.sql
      .exec(
        `SELECT MIN(requested_at) AS oldest FROM wake_requests
         WHERE status IN ('pending', 'hook_awake', 'read')`
      )
      .toArray() as Array<{ oldest: number | null }>;
    const candidates: number[] = [];
    if (typeof rows[0]?.next_exp === 'number' && rows[0].next_exp > 0) {
      candidates.push(rows[0].next_exp);
    }
    if (typeof wakeRows[0]?.oldest === 'number' && wakeRows[0].oldest > 0) {
      // Wake-timeout push must fire even if nobody polls the room.
      candidates.push(wakeRows[0].oldest + this.wakeExpiryMs());
    }
    if (candidates.length > 0) {
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, Math.min(...candidates)));
    }
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    this.expireWakeRequests(now);
    const expiredRows = this.sql
      .exec(
        `SELECT * FROM tasks
         WHERE confirmed_by_supervisor = 1
           AND status IN ('assigned', 'in_progress')
           AND lease_expires_at IS NOT NULL
           AND lease_expires_at <= ?`,
        now
      )
      .toArray() as unknown as TaskRow[];

    if (expiredRows.length === 0) {
      await this.scheduleNextLeaseAlarm();
      return;
    }

    const agents = this.getAgentRows();
    const affectedTopics = new Set<string>();
    for (const row of expiredRows) {
      const tid = row.topic_id || DEFAULT_TOPIC_ID;
      affectedTopics.add(tid);
      this.sql.exec(
        `UPDATE tasks SET status = 'expired', lease_expires_at = NULL, updated_at = ? WHERE id = ?`,
        now,
        row.id
      );
      this.recordAudit('system', 'lease_expired', row.id, {
        previous_status: row.status,
        assignee: row.assignee,
        topic_id: tid,
      });
      const assigneeName = agents[row.assignee]?.name || row.assignee;
      this.postSystem(
        `⏰ Sewa tugas ${row.id} “${row.title}” (${assigneeName}) telah kedaluwarsa, hak pelaksanaan otomatis dilepas, supervisor silakan putuskan tugaskan ulang atau batalkan.`,
        { topic_id: tid },
        tid
      );
    }

    for (const tid of affectedTopics) {
      this.broadcast('tasks', { topic_id: tid, tasks: this.getTasks(tid) });
    }
    this.broadcast('room_state', this.buildRoomState());
    await this.scheduleNextLeaseAlarm();
  }

  private insertMessage(params: {
    topic_id: string;
    sender: SenderId;
    sender_name: string;
    kind: MessageKind;
    content: string;
    target: MessageTarget;
    client_msg_id?: string | null;
    meta?: MessageReplyMeta | null;
  }): { message: ChatMessage; duplicate: boolean } {
    const clientMsgId = params.client_msg_id?.trim() || null;
    if (clientMsgId) {
      const existing = this.sql
        .exec(
          `SELECT * FROM messages WHERE sender = ? AND client_msg_id = ?`,
          params.sender,
          clientMsgId
        )
        .toArray() as unknown as MessageRow[];
      if (existing.length > 0) {
        return { message: this.mapMessage(existing[0]), duplicate: true };
      }
    }

    const now = Date.now();
    const metaJson = params.meta ? JSON.stringify(params.meta) : null;
    this.sql.exec(
      `INSERT INTO messages (topic_id, sender, sender_name, kind, content, target, client_msg_id, meta_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params.topic_id,
      params.sender,
      params.sender_name,
      params.kind,
      params.content,
      params.target,
      clientMsgId,
      metaJson,
      now
    );

    const inserted = this.sql
      .exec(`SELECT * FROM messages WHERE id = last_insert_rowid()`)
      .toArray() as unknown as MessageRow[];
    const message = this.mapMessage(inserted[0]);
    const meta = this.getMetaRow();
    this.broadcast('message', message, {
      supervisorOnly: meta.mode === 'dispatch_only',
    });
    return { message, duplicate: false };
  }

  private postSystem(
    content: string,
    meta?: MessageReplyMeta,
    topicId?: string
  ): ChatMessage {
    const tid = topicId || this.getMetaRow().active_topic_id;
    return this.insertMessage({
      topic_id: tid,
      sender: 'system',
      sender_name: 'Sistem kendali',
      kind: 'system',
      content,
      target: 'all',
      meta: meta ?? null,
    }).message;
  }

  // Demotion disposition (T-010, revised by T-011 supervisor ruling
  // 2026-12-21): demoting a trusted external member returns them to an
  // ordinary member who keeps ONLY the reviewer role — and even that
  // only for cards a supervisor NEWLY assigns after the demotion.
  // Execution cards (proposed/assigned/in_progress/blocked) are
  // unassigned, un-confirmed and parked blocked; every card naming them
  // as reviewer (any undecided status) has the reviewer seat vacated
  // and parked publicly (awaiting_supervisor) for the supervisor to
  // reassign / freeze / complete / delete. Nothing is auto-reassigned
  // and nothing returns to the demoted member. A card they executed
  // that is already in review by someone else is left alone; if the
  // reviewer returns it, handleUpdateTask parks it instead of bouncing
  // it back into their hands.
  private async handleMemberDemotion(
    memberId: AgentId,
    memberName: string,
    actor: AuthRole = 'supervisor'
  ): Promise<
    Array<{
      id: string;
      title: string;
      topic_id: string;
      previous_status: TaskStatus;
      roles: string[];
    }>
  > {
    const now = Date.now();
    const affected: Array<{
      id: string;
      title: string;
      topic_id: string;
      previous_status: TaskStatus;
      roles: string[];
    }> = [];
    const affectedTopics = new Set<string>();

    for (const task of this.getTasks('all')) {
      const wasAssignee =
        task.assignee === memberId &&
        ['proposed', 'assigned', 'in_progress', 'blocked'].includes(task.status);
      const wasReviewer =
        task.reviewer === memberId &&
        ['proposed', 'assigned', 'in_progress', 'review', 'blocked'].includes(task.status);
      if (!wasAssignee && !wasReviewer) continue;

      const roles: string[] = [];
      if (wasAssignee) roles.push('Eksekusi');
      if (wasReviewer) roles.push('Peninjau');
      const note =
        `${task.progress_note ? `${task.progress_note}\n` : ''}` +
        `[Penanganan penurunan] “${memberName}” telah diturunkan menjadi anggota biasa (hanya mempertahankan peran peninjau), kepemilikan ${roles.join('+')} kartu ini dilepas,` +
        `diparkir terbuka menunggu keputusan supervisor: tugaskan ulang / bekukan (tetap terhambat) / selesaikan / hapus.` +
        `Tugas yang belum selesai tidak akan kembali ke tangan yang diturunkan; nanti supervisor bisa menunjuknya lagi untuk meninjau.`;

      if (wasAssignee) {
        // Scope hash covers the assignee, so recompute it for the empty
        // sentinel and drop the supervisor confirmation: nobody may
        // execute this card until the supervisor reassigns + re-confirms.
        const scopeHash = await computeTaskScopeHash({
          title: task.title,
          description: task.description,
          forbidden: task.forbidden,
          deliverable: task.deliverable,
          assignee: '',
        });
        this.sql.exec(
          `UPDATE tasks SET
            assignee = '', reviewer = ?, reviewer_suggested = CASE WHEN ? THEN 0 ELSE reviewer_suggested END,
            awaiting_supervisor = 1, status = 'blocked',
            confirmed_by_supervisor = 0, scope_hash = ?, confirmed_scope_hash = NULL,
            lease_expires_at = NULL, progress_note = ?, updated_at = ?
           WHERE id = ?`,
          wasReviewer ? null : task.reviewer,
          wasReviewer ? 1 : 0,
          scopeHash,
          note,
          now,
          task.id
        );
      } else {
        // Reviewer-only: vacate the reviewer seat and park publicly.
        // A card already in review also parks blocked (nobody may
        // approve it until the supervisor assigns a reviewer); a card
        // still being executed by someone else keeps executing with
        // the reviewer seat visibly awaiting a supervisor decision.
        const parkBlocked = task.status === 'review';
        this.sql.exec(
          `UPDATE tasks SET
            reviewer = NULL, reviewer_suggested = 0, awaiting_supervisor = 1,
            status = ?, lease_expires_at = ?, progress_note = ?, updated_at = ?
           WHERE id = ?`,
          parkBlocked ? 'blocked' : task.status,
          parkBlocked ? null : task.lease_expires_at,
          note,
          now,
          task.id
        );
      }

      this.recordAudit('system', 'task_unassigned_on_demotion', task.id, {
        member_id: memberId,
        demoted_by: actor,
        previous_status: task.status,
        previous_assignee: task.assignee,
        previous_reviewer: task.reviewer,
        roles,
        disposition_options: ['reassign', 'freeze', 'complete', 'delete'],
      });
      affected.push({
        id: task.id,
        title: task.title,
        topic_id: task.topic_id,
        previous_status: task.status,
        roles,
      });
      affectedTopics.add(task.topic_id);
    }

    if (affected.length === 0) {
      this.postSystem(
        `ℹ️ Supervisor: “${memberName}” telah diturunkan menjadi anggota biasa (hanya mempertahankan peran peninjau), masih bisa dibangunkan untuk ikut diskusi,` +
          `nanti Anda bisa menunjuknya lagi untuk meninjau; saat ini tidak ada kartu tugas belum selesai yang perlu ditangani.` +
          `Jika ingin memberi tugas pelaksanaan kepadanya, naikkan dulu lagi menjadi anggota tepercaya.`
      );
    } else {
      for (const topicId of affectedTopics) {
        const cards = affected.filter((a) => a.topic_id === topicId);
        const list = cards
          .map((a) => `${a.id} “${a.title}” (semula ${a.roles.join('+')}, ${a.previous_status})`)
          .join('、');
        this.postSystem(
          `⚠️ Supervisor: “${memberName}” telah diturunkan menjadi anggota biasa (hanya mempertahankan peran peninjau), masih bisa dibangunkan untuk ikut diskusi,` +
            `tetapi tugas yang belum selesai bukan lagi miliknya, tidak akan lagi dibangunkan untuk menjalankannya karena tugas; peninjauan yang telah ditugaskan kepadanya juga telah dilepas,` +
            `nanti Anda yang memutuskan apakah menunjuknya lagi untuk meninjau.` +
            `${cards.length} kartu berikut telah dilepas kepemilikannya dan diparkir terbuka, kemajuannya terlihat di papan, menunggu penanganan Anda: ${list}.` +
            `Pilihan langkah berikutnya: 1) Tugaskan ulang—buka “Edit / Tugaskan ulang” pada kartu tugas untuk mengganti penanggung jawab atau peninjau, setelah ditugaskan ulang konfirmasi ulang penugasan;` +
            `2) Bekukan—tetap terhambat tidak bergerak, putuskan nanti; 3) Selesaikan—buka kartu tugas dan klik “Verifikasi selesai”;` +
            `4) Hapus—buka kartu tugas dan klik “Hapus”. Sistem tidak akan mengalihkan penugasan otomatis.`,
          { demoted_member_id: memberId, affected_task_ids: cards.map((a) => a.id) },
          topicId
        );
        this.broadcast('tasks', { topic_id: topicId, tasks: this.getTasks(topicId) });
      }
    }

    this.touchAgentPresence(memberId, { state: 'idle', forcePersist: true });
    await this.scheduleNextLeaseAlarm();
    return affected;
  }

  private updateTopicState(
    topicId: string,
    fields: Partial<{
      title: string;
      phase: RoomPhase;
      next_speaker: AgentId | null;
      turn_seq: number;
      single_target_mode: number;
      ai_turns_used: number;
      exec_pings_used: number;
      consecutive_passes: number;
    }>
  ): void {
    const current = this.resolveTopicRow(topicId);
    const now = Date.now();
    this.sql.exec(
      `UPDATE topics SET
        title = ?,
        phase = ?,
        next_speaker = ?,
        turn_seq = ?,
        single_target_mode = ?,
        ai_turns_used = ?,
        exec_pings_used = ?,
        consecutive_passes = ?,
        updated_at = ?
       WHERE id = ?`,
      fields.title ?? current.title,
      fields.phase ?? current.phase,
      fields.next_speaker !== undefined ? fields.next_speaker : current.next_speaker,
      fields.turn_seq ?? current.turn_seq,
      fields.single_target_mode ?? current.single_target_mode,
      fields.ai_turns_used ?? current.ai_turns_used,
      fields.exec_pings_used ?? current.exec_pings_used,
      fields.consecutive_passes ?? current.consecutive_passes,
      now,
      current.id
    );

    const meta = this.getMetaRow();
    if (meta.active_topic_id === current.id) {
      this.sql.exec(
        `UPDATE room_meta SET
          topic = ?,
          phase = ?,
          next_speaker = ?,
          turn_seq = ?,
          single_target_mode = ?,
          ai_turns_used = ?,
          exec_pings_used = ?,
          consecutive_passes = ?,
          updated_at = ?
         WHERE id = 1`,
        fields.title ?? current.title,
        fields.phase ?? current.phase,
        fields.next_speaker !== undefined ? fields.next_speaker : current.next_speaker,
        fields.turn_seq ?? current.turn_seq,
        fields.single_target_mode ?? current.single_target_mode,
        fields.ai_turns_used ?? current.ai_turns_used,
        fields.exec_pings_used ?? current.exec_pings_used,
        fields.consecutive_passes ?? current.consecutive_passes,
        now
      );
    }

    this.broadcast('room_state', this.buildRoomState());
  }

  private updateRoomMeta(
    fields: Partial<{
      room_id: string;
      title: string;
      active_topic_id: string;
      supervisor_name: string;
      supervisor_title: string;
      mode: RoomMode;
      ui_theme: UiTheme;
      max_ai_turns: number;
      max_exec_pings: number;
      daily_dispatches_used: number;
      max_daily_dispatches: number;
      lease_minutes: number;
    }>
  ): void {
    const current = this.getMetaRow();
    const now = Date.now();
    this.sql.exec(
      `UPDATE room_meta SET
        room_id = ?,
        title = ?,
        active_topic_id = ?,
        supervisor_name = ?,
        supervisor_title = ?,
        mode = ?,
        ui_theme = ?,
        max_ai_turns = ?,
        max_exec_pings = ?,
        daily_dispatches_used = ?,
        max_daily_dispatches = ?,
        lease_minutes = ?,
        updated_at = ?
       WHERE id = 1`,
      fields.room_id ?? current.room_id,
      fields.title ?? current.title,
      fields.active_topic_id ?? current.active_topic_id,
      fields.supervisor_name ?? current.supervisor_name,
      fields.supervisor_title ?? current.supervisor_title,
      fields.mode ?? current.mode,
      fields.ui_theme ?? current.ui_theme ?? 'paper',
      fields.max_ai_turns ?? current.max_ai_turns,
      fields.max_exec_pings ?? current.max_exec_pings,
      fields.daily_dispatches_used ?? current.daily_dispatches_used,
      fields.max_daily_dispatches ?? current.max_daily_dispatches,
      fields.lease_minutes ?? current.lease_minutes,
      now
    );

    if (fields.active_topic_id) {
      const t = this.resolveTopicRow(fields.active_topic_id);
      this.sql.exec(
        `UPDATE room_meta SET topic = ?, phase = ?, next_speaker = ?, turn_seq = ?, single_target_mode = ?, ai_turns_used = ?, exec_pings_used = ?, consecutive_passes = ? WHERE id = 1`,
        t.title,
        t.phase,
        t.next_speaker,
        t.turn_seq,
        t.single_target_mode,
        t.ai_turns_used,
        t.exec_pings_used,
        t.consecutive_passes
      );
    }

    this.broadcast('room_state', this.buildRoomState());
  }

  private touchAgentPresence(
    agent: AgentId,
    opts?: { state?: AgentActivityState; cursorMsgId?: number; forcePersist?: boolean }
  ): void {
    const row = this.getAgentRows()[agent];
    if (!row) return;

    const now = Date.now();
    const prevSeen = this.liveSeenAt[agent] ?? row.last_seen_at ?? 0;
    const wasOffline = now - prevSeen > PRESENCE_OFFLINE_MS;
    const nextState: AgentActivityState =
      opts?.state ?? (row.state === 'offline' ? 'idle' : row.state);
    const nextCursor =
      opts?.cursorMsgId !== undefined
        ? Math.max(row.cursor_msg_id, opts.cursorMsgId)
        : row.cursor_msg_id;

    this.liveSeenAt[agent] = now;

    const lastPersisted = this.lastPersistedSeenAt[agent] ?? row.last_seen_at ?? 0;
    const stateChanged = nextState !== row.state;
    const cursorAdvanced = nextCursor > row.cursor_msg_id;
    const shouldPersist =
      opts?.forcePersist ||
      wasOffline ||
      stateChanged ||
      cursorAdvanced ||
      now - lastPersisted >= PRESENCE_FLUSH_MS;

    if (shouldPersist) {
      this.lastPersistedSeenAt[agent] = now;
      this.sql.exec(
        `UPDATE agents SET state = ?, last_seen_at = ?, cursor_msg_id = ? WHERE id = ?`,
        nextState,
        now,
        nextCursor,
        agent
      );
      if (wasOffline || stateChanged) {
        this.broadcast('room_state', this.buildRoomState());
      }
    }
  }

  private checkAgentRateLimit(agent: AgentId): boolean {
    const now = Date.now();
    const list = (this.agentRateWindow[agent] || []).filter(
      (ts) => now - ts < AGENT_MSG_RATE_WINDOW_MS
    );
    if (list.length >= AGENT_MSG_RATE_LIMIT) {
      this.agentRateWindow[agent] = list;
      return false;
    }
    list.push(now);
    this.agentRateWindow[agent] = list;
    return true;
  }

  private evaluateWakeForTopic(
    agent: AgentId,
    topic: TopicRow,
    unreadMessages: ChatMessage[],
    tasks: TaskItem[]
  ): {
    should_wake: boolean;
    wake_reason: string | null;
    wake_key: string | null;
    suggested_poll_ms: number;
    wake_msg_id: number;
  } {
    const meta = this.getMetaRow();
    const agentRow = this.getAgentRows()[agent];
    if (!agentRow || agentRow.enabled !== 1) {
      return { should_wake: false, wake_reason: null, wake_key: null, suggested_poll_ms: 30_000, wake_msg_id: 0 };
    }
    const now = Date.now();

    if (topic.phase === 'PAUSED') {
      return { should_wake: false, wake_reason: null, wake_key: null, suggested_poll_ms: 30_000, wake_msg_id: 0 };
    }

    const relevantSupervisorMsgs = unreadMessages.filter(
      (m) => m.sender === 'supervisor' && (m.target === agent || m.target === 'all')
    );
    if (relevantSupervisorMsgs.length > 0 && meta.mode !== 'dispatch_only') {
      const latestId = relevantSupervisorMsgs[relevantSupervisorMsgs.length - 1].id;
      return {
        should_wake: true,
        wake_reason: 'supervisor_command',
        wake_key: `sup_msg:${topic.id}:${latestId}`,
        suggested_poll_ms: 3_000,
        wake_msg_id: latestId,
      };
    }

    if (meta.mode !== 'dispatch_only') {
      const peerMsgs = unreadMessages.filter(
        (m) =>
          m.sender !== 'supervisor' &&
          m.sender !== 'system' &&
          m.sender !== agent &&
          (m.target === agent || m.target === 'all') &&
          m.kind !== 'pass'
      );
      if (
        peerMsgs.length > 0 &&
        (topic.phase !== 'EXECUTING' || topic.exec_pings_used < meta.max_exec_pings)
      ) {
        const latestId = peerMsgs[peerMsgs.length - 1].id;
        return {
          should_wake: true,
          wake_reason: 'peer_message',
          wake_key: `peer_msg:${topic.id}:${latestId}`,
          suggested_poll_ms: 3_000,
          wake_msg_id: latestId,
        };
      }
    }

    if (topic.phase === 'AWAITING_CONFIRM') {
      return { should_wake: false, wake_reason: null, wake_key: null, suggested_poll_ms: 15_000, wake_msg_id: 0 };
    }

    if (topic.phase === 'IDLE') {
      return { should_wake: false, wake_reason: null, wake_key: null, suggested_poll_ms: 30_000, wake_msg_id: 0 };
    }

    if (topic.phase === 'DISCUSSING') {
      if (meta.mode === 'dispatch_only') {
        return { should_wake: false, wake_reason: null, wake_key: null, suggested_poll_ms: 30_000, wake_msg_id: 0 };
      }
      if (topic.next_speaker === agent && agentRow.handled_turn_seq < topic.turn_seq) {
        return {
          should_wake: true,
          wake_reason: 'your_turn_to_discuss',
          wake_key: `discuss:${topic.id}:${topic.turn_seq}`,
          suggested_poll_ms: 2_000,
          wake_msg_id: 0,
        };
      }
      return { should_wake: false, wake_reason: null, wake_key: null, suggested_poll_ms: 2_500, wake_msg_id: 0 };
    }

    // EXECUTING phase: only verified, scope_hash-intact tasks trigger execution.
    // Discuss-only external members must never be woken into execution by a
    // legacy card naming them; supervisor-trusted external members wake
    // exactly like builtin executors.
    const assignedTasks =
      this.canTakeTasks(agent)
        ? tasks.filter(
            (t) =>
              t.assignee === agent &&
              (t.status === 'assigned' || t.status === 'in_progress') &&
              t.confirmed_by_supervisor &&
              t.confirmed_scope_hash === t.scope_hash
          )
        : [];
    if (assignedTasks.length > 0) {
      return {
        should_wake: true,
        wake_reason: 'assigned_tasks_pending',
        wake_key: `assigned:${topic.id}:${assignedTasks.map((t) => `${t.id}:${t.scope_hash.slice(0, 8)}`).join(',')}`,
        suggested_poll_ms: 3_000,
        wake_msg_id: 0,
      };
    }

    // Reviewer wake: an ordinary member keeps the reviewer role, so a
    // supervisor-assigned review card wakes them even though they may
    // never be woken into execution.
    const reviewTasks = tasks.filter(
      (t) => t.reviewer === agent && t.status === 'review' && t.confirmed_by_supervisor
    );
    if (reviewTasks.length > 0) {
      return {
        should_wake: true,
        wake_reason: 'peer_review_requested',
        wake_key: `review:${topic.id}:${reviewTasks.map((t) => `${t.id}:${t.updated_at}`).join(',')}`,
        suggested_poll_ms: 3_000,
        wake_msg_id: 0,
      };
    }

    const quietExecMs = now - topic.updated_at > 60_000 ? 12_000 : 3_500;
    return { should_wake: false, wake_reason: null, wake_key: null, suggested_poll_ms: quietExecMs, wake_msg_id: 0 };
  }

  private async handleCreateWsTicket(auth: AuthContext): Promise<Response> {
    const role = auth.role;
    const now = Date.now();
    this.sql.exec(`DELETE FROM ws_tickets WHERE expires_at < ?`, now);

    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    const ticket = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    const expiresAt = now + 45_000;

    this.sql.exec(
      `INSERT INTO ws_tickets (ticket, role, expires_at, device_id) VALUES (?, ?, ?, ?)`,
      ticket,
      role,
      expiresAt,
      auth.deviceId
    );

    return jsonResponse({ ok: true, ticket, role, expires_at: expiresAt });
  }

  private consumeWsTicket(ticket: string): { role: AuthRole; deviceId: string | null } | null {
    const now = Date.now();
    const rows = this.sql
      .exec(`SELECT role, expires_at, device_id FROM ws_tickets WHERE ticket = ?`, ticket)
      .toArray() as Array<{ role: AuthRole; expires_at: number; device_id: string | null }>;
    if (rows.length === 0) return null;
    this.sql.exec(`DELETE FROM ws_tickets WHERE ticket = ?`, ticket);
    if (rows[0].expires_at < now) return null;
    const role = rows[0].role;
    if (role !== 'supervisor') {
      const ag = this.getAgentRows()[role];
      if (!ag || ag.enabled !== 1) return null;
    }
    // A ticket minted by a device session dies with that session.
    const deviceId = rows[0].device_id || null;
    if (deviceId) {
      const dev = this.sql
        .exec(
          `SELECT id FROM device_sessions WHERE id = ? AND revoked_at IS NULL AND expires_at >= ?`,
          deviceId,
          now
        )
        .toArray();
      if (dev.length === 0) return null;
    }
    return { role, deviceId };
  }

  private handleWebSocketUpgrade(request: Request, role: AuthRole, requestedTopic?: string, deviceId?: string | null): Response {
    const upgradeHeader = request.headers.get('Upgrade');
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
      return errorResponse('Expected Upgrade: websocket', 426, 'UPGRADE_REQUIRED');
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server, deviceId ? [role, `device:${deviceId}`] : [role]);

    server.send(
      JSON.stringify({
        type: 'snapshot',
        payload: this.getSnapshot(role, 120, requestedTopic),
        server_time: Date.now(),
      })
    );

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return;
    try {
      const parsed = JSON.parse(message) as { type?: string };
      if (parsed.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', server_time: Date.now() }));
      }
    } catch {
      // ignore malformed frames
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // ignore
    }
  }

  private async handlePostMessage(request: Request, role: AuthRole): Promise<Response> {
    if (role !== 'supervisor' && !this.checkAgentRateLimit(role)) {
      return errorResponse(
        `Agent rate limit exceeded (max ${AGENT_MSG_RATE_LIMIT} messages/min)`,
        429,
        'RATE_LIMITED'
      );
    }

    const body = (await request.json().catch(() => null)) as {
      content?: string;
      kind?: MessageKind;
      target?: MessageTarget;
      topic_id?: string;
      reply_to_id?: number;
      client_msg_id?: string;
      ready_for_confirm?: boolean;
      proposed_tasks?: Array<{
        title: string;
        description?: string;
        forbidden?: string;
        assignee: AgentId;
        reviewer?: AgentId | 'supervisor' | null;
        deliverable?: string;
      }>;
    } | null;

    if (!body || typeof body.content !== 'string') {
      return errorResponse('Missing message content');
    }

    const content = body.content.trim();
    const kind: MessageKind = body.kind || 'chat';
    if (!content && kind !== 'pass') {
      return errorResponse('Message content cannot be empty');
    }
    if (content.length > 12_000) {
      return errorResponse('Message exceeds 12,000 character limit');
    }

    const topicRow = this.resolveTopicRow(body.topic_id);
    const meta = this.getMetaRow();

    // When Supervisor posts in a specific topic tab, automatically make it the active focus topic
    if (role === 'supervisor' && topicRow.id !== meta.active_topic_id) {
      this.updateRoomMeta({ active_topic_id: topicRow.id });
    }

    if (this.isSupervisor(role) && content.startsWith('/')) {
      const cmdRes = await this.handleSupervisorSlashCommand(content, topicRow.id, role);
      if (cmdRes) return cmdRes;
    }

    const enabledAgents = this.getEnabledAgentRows();
    const agentsMap = this.getAgentRows();
    const target = detectMentionTarget(
      content,
      enabledAgents.map((a) => ({ id: a.id, name: a.name })),
      meta.supervisor_name || 'Supervisor',
      body.target
    );
    const senderName =
      role === 'supervisor'
        ? meta.supervisor_name || 'Supervisor'
        : agentsMap[role]?.name || role;

    if (role !== 'supervisor' && topicRow.phase === 'PAUSED') {
      return errorResponse('Room is paused by supervisor', 409, 'ROOM_PAUSED');
    }

    if (role !== 'supervisor' && kind === 'pass') {
      this.touchAgentPresence(role, { state: 'idle', forcePersist: true });
      this.sql.exec(`UPDATE agents SET handled_turn_seq = ? WHERE id = ?`, topicRow.turn_seq, role);

      if (topicRow.phase === 'DISCUSSING' && topicRow.next_speaker === role) {
        const nextPasses = topicRow.consecutive_passes + 1;
        const enabledIds = this.getEnabledAgentIds();
        const hasProposedTasks = this.getTasks(topicRow.id).some((t) => t.status === 'proposed');

        if (
          nextPasses >= Math.max(1, enabledIds.length) ||
          topicRow.ai_turns_used >= Math.max(2, enabledIds.length) ||
          hasProposedTasks ||
          topicRow.single_target_mode === 1
        ) {
          this.updateTopicState(topicRow.id, {
            phase: 'AWAITING_CONFIRM',
            next_speaker: null,
            consecutive_passes: 0,
          });
          this.postSystem(
            `${senderName} menyatakan tidak ada tambahan, diskusi mengerucut, menunggu konfirmasi atau instruksi supervisor.`,
            undefined,
            topicRow.id
          );
        } else {
          const next = nextParticipant(role, enabledIds);
          this.updateTopicState(topicRow.id, {
            next_speaker: next,
            turn_seq: topicRow.turn_seq + 1,
            consecutive_passes: nextPasses,
          });
        }
      }

      this.autoAckWakeReplied(role, topicRow.id, null);
      const phaseAfterPass = this.getTopicRow(topicRow.id)?.phase;
      if (
        topicRow.phase === 'DISCUSSING' &&
        phaseAfterPass === 'AWAITING_CONFIRM' &&
        !this.canUsePush(role)
      ) {
        this.queuePush('ai_reply_done', this.supervisorHumanRoles(), role, '/?view=chat');
      }
      return jsonResponse({ ok: true, passed: true, room: this.buildRoomState(topicRow.id) });
    }

    // Build optional quote/reply metadata
    let msgMeta: MessageReplyMeta | null = null;
    if (body.ready_for_confirm) {
      msgMeta = { ...(msgMeta || {}), ready_for_confirm: true };
    }
    if (typeof body.reply_to_id === 'number' && Number.isFinite(body.reply_to_id)) {
      const quoted = this.getMessageById(Math.round(body.reply_to_id));
      if (quoted && quoted.topic_id === topicRow.id) {
        const excerpt =
          quoted.content.length > 140 ? `${quoted.content.slice(0, 140)}…` : quoted.content;
        msgMeta = {
          ...(msgMeta || {}),
          reply_to_id: quoted.id,
          reply_to_sender: quoted.sender_name,
          reply_to_sender_id: quoted.sender,
          reply_to_excerpt: excerpt,
        };
      }
    }

    const { message, duplicate } = this.insertMessage({
      topic_id: topicRow.id,
      sender: role,
      sender_name: senderName,
      kind,
      content,
      target,
      client_msg_id: body.client_msg_id ?? null,
      meta: msgMeta,
    });

    if (duplicate) {
      return jsonResponse({
        ok: true,
        duplicate: true,
        message,
        room: this.buildRoomState(topicRow.id),
      });
    }

    if (role !== 'supervisor') {
      this.autoAckWakeReplied(role, topicRow.id, message.id);
    }

    const enabledIds = this.getEnabledAgentIds();
    const createdTasks: TaskItem[] = [];
    // Discuss-only external members may discuss in chat but cannot create
    // task drafts, even bundled into a message; their proposed_tasks are
    // dropped. Trusted external members may propose like builtin members,
    // and supervisors may always propose. T-011: an invalid reviewer in a
    // proposal (self-review, unknown member, or an ordinary member named
    // by a non-supervisor) is NOT auto-replaced — the reviewer seat is
    // parked empty, publicly awaiting a supervisor decision.
    if (
      Array.isArray(body.proposed_tasks) &&
      body.proposed_tasks.length > 0 &&
      (this.isSupervisor(role) || !this.isDiscussOnly(role))
    ) {
      for (const raw of body.proposed_tasks.slice(0, 10)) {
        if (!raw.title || !raw.assignee || !agentsMap[raw.assignee]) continue;
        if (!this.canTakeTasks(raw.assignee)) continue; // discuss-only assignee
        const reviewerParked =
          raw.reviewer !== undefined &&
          raw.reviewer !== null &&
          (raw.reviewer === raw.assignee ||
            (raw.reviewer !== 'supervisor' && !agentsMap[raw.reviewer]) ||
            (!this.isSupervisor(role) && this.isDiscussOnly(raw.reviewer)));
        const reviewer =
          raw.reviewer === undefined
            ? this.defaultReviewerFor(raw.assignee)
            : reviewerParked
              ? null
              : raw.reviewer;
        const parkReason =
          raw.reviewer === raw.assignee
            ? 'self_review'
            : raw.reviewer && raw.reviewer !== 'supervisor' && !agentsMap[raw.reviewer]
              ? 'unknown_reviewer'
              : 'ordinary_reviewer_requires_supervisor';
        const created = await this.createTaskRecord({
          topic_id: topicRow.id,
          title: raw.title.trim(),
          description: (raw.description || '').trim(),
          forbidden: (raw.forbidden || '').trim(),
          assignee: raw.assignee,
          reviewer,
          reviewer_is_suggestion: raw.reviewer === undefined && Boolean(reviewer),
          proposed_by: role,
          deliverable: (raw.deliverable || '').trim(),
          confirmed: false,
          awaiting_supervisor: reviewerParked,
          progress_note: reviewerParked
            ? `[Menunggu keputusan supervisor] Peninjau awal draf ${raw.reviewer} tidak dapat ditunjuk langsung (${parkReason}),` +
              `kepemilikan peninjauan telah dilepas dan diparkir terbuka, tidak diganti otomatis; menunggu supervisor memutuskan peninjau.`
            : '',
        });
        if (reviewerParked) {
          this.recordAudit('system', 'reviewer_parked_awaiting_supervisor', created.id, {
            previous_reviewer: raw.reviewer,
            new_reviewer: null,
            reason: parkReason,
            source: 'proposed_tasks',
            proposed_by: role,
          });
        }
        createdTasks.push(created);
      }
    }

    if (role === 'supervisor') {
      if (meta.mode === 'dispatch_only' || topicRow.phase === 'EXECUTING') {
        // Do not alter execution or dispatch_only phase on chat messages
      } else if (enabledIds.length > 0) {
        const isSpecificAgent = target !== 'all' && target !== 'supervisor' && enabledIds.includes(target);
        const firstSpeaker: AgentId = isSpecificAgent ? target : enabledIds[0];
        const singleMode = isSpecificAgent ? 1 : 0;
        const resetTurns =
          topicRow.phase === 'IDLE' ||
          topicRow.phase === 'AWAITING_CONFIRM' ||
          topicRow.phase === 'PAUSED';

        this.updateTopicState(topicRow.id, {
          phase: 'DISCUSSING',
          next_speaker: firstSpeaker,
          turn_seq: topicRow.turn_seq + 1,
          single_target_mode: singleMode,
          ai_turns_used: resetTurns ? 0 : topicRow.ai_turns_used,
          consecutive_passes: 0,
        });
      }
    } else {
      this.touchAgentPresence(role, {
        state: topicRow.phase === 'EXECUTING' ? 'working' : 'idle',
        cursorMsgId: message.id,
        forcePersist: true,
      });
      this.sql.exec(`UPDATE agents SET handled_turn_seq = ? WHERE id = ?`, topicRow.turn_seq, role);

      if (topicRow.phase === 'DISCUSSING' && meta.mode !== 'dispatch_only') {
        const nextTurns = topicRow.ai_turns_used + 1;
        const explicitPeerTarget =
          target !== 'all' && target !== 'supervisor' && target !== role && enabledIds.includes(target)
            ? target
            : null;
        const nextPeer = explicitPeerTarget || nextParticipant(role, enabledIds);
        const wantsConfirm = Boolean(body.ready_for_confirm);

        const effectiveMaxTurns =
          meta.mode === 'standup_sync'
            ? Math.max(1, enabledIds.length)
            : meta.mode === 'brainstorm'
              ? Math.min(30, meta.max_ai_turns + 4)
              : meta.max_ai_turns;

        if (nextTurns >= effectiveMaxTurns) {
          this.updateTopicState(topicRow.id, {
            phase: 'AWAITING_CONFIRM',
            next_speaker: null,
            ai_turns_used: nextTurns,
            consecutive_passes: 0,
          });
          const limitNotice =
            meta.mode === 'standup_sync'
              ? `📋 Sinkronisasi laporan bergiliran selesai (total ${nextTurns} peserta melapor), menunggu supervisor memeriksa atau memberi langkah berikutnya.`
              : `Batas diskusi putaran ini telah tercapai (${nextTurns}/${effectiveMaxTurns}), otomatis jeda menunggu keputusan supervisor atau klik “Lanjutkan diskusi”.`;
          this.postSystem(limitNotice, undefined, topicRow.id);
        } else if (wantsConfirm && (nextTurns >= 2 || topicRow.single_target_mode === 1)) {
          this.updateTopicState(topicRow.id, {
            phase: 'AWAITING_CONFIRM',
            next_speaker: null,
            ai_turns_used: nextTurns,
            consecutive_passes: 0,
          });
          this.postSystem(
            `${senderName} telah mengajukan draf pembagian kerja, menunggu supervisor mengonfirmasi mulai kerja.`,
            undefined,
            topicRow.id
          );
        } else if (topicRow.single_target_mode === 1 && !explicitPeerTarget) {
          const hasDraft = this.getTasks(topicRow.id).some((t) => t.status === 'proposed');
          this.updateTopicState(topicRow.id, {
            phase: hasDraft ? 'AWAITING_CONFIRM' : 'IDLE',
            next_speaker: null,
            ai_turns_used: nextTurns,
            consecutive_passes: 0,
          });
        } else {
          this.updateTopicState(topicRow.id, {
            next_speaker: nextPeer,
            turn_seq: topicRow.turn_seq + 1,
            ai_turns_used: nextTurns,
            single_target_mode: 0,
            consecutive_passes: 0,
          });
        }
      } else if (topicRow.phase === 'EXECUTING' && meta.mode !== 'dispatch_only') {
        if (target !== 'all' && target !== 'supervisor' && target !== role && enabledIds.includes(target)) {
          const nextPings = topicRow.exec_pings_used + 1;
          this.updateTopicState(topicRow.id, { exec_pings_used: nextPings });
          if (nextPings >= meta.max_exec_pings) {
            this.postSystem(
              `Pertanyaan antaranggota selama pelaksanaan telah mencapai batas (${nextPings}/${meta.max_exec_pings}), selanjutnya perlu dikoordinasikan supervisor.`,
              undefined,
              topicRow.id
            );
          }
        }
      }
    }

    // Push events (generic copy only, never message content):
    // - explicit @mention of a human (supervisor or human member)
    // - AI reply finished and the room now waits for a human
    if (target === 'supervisor' && role !== 'supervisor') {
      this.queuePush('mention', ['supervisor'], role, '/?view=chat', { coalesce: false });
    } else if (
      target !== 'all' &&
      target !== 'supervisor' &&
      target !== role &&
      this.canUsePush(target)
    ) {
      this.queuePush('mention', [target], role, '/?view=chat', { coalesce: false });
    }
    const phaseAfter = this.getTopicRow(topicRow.id)?.phase;
    if (
      role !== 'supervisor' &&
      !this.canUsePush(role) &&
      createdTasks.length === 0 &&
      topicRow.phase === 'DISCUSSING' &&
      (phaseAfter === 'AWAITING_CONFIRM' || phaseAfter === 'IDLE')
    ) {
      this.queuePush('ai_reply_done', this.supervisorHumanRoles(), role, '/?view=chat');
    }

    return jsonResponse({
      ok: true,
      message,
      created_tasks: createdTasks,
      room: this.buildRoomState(topicRow.id),
    });
  }

  private handleDeleteMessage(msgId: number, role: AuthRole): Response {
    if (!this.isRootSupervisor(role)) {
      return errorResponse('Only the root supervisor can delete messages', 403, 'ROOT_SUPERVISOR_ONLY');
    }
    const existing = this.getMessageById(msgId);
    if (!existing) {
      return errorResponse(`Message #${msgId} not found`, 404, 'NOT_FOUND');
    }
    this.sql.exec(`DELETE FROM messages WHERE id = ?`, msgId);
    this.recordAudit('supervisor', 'message_deleted', null, {
      message_id: msgId,
      topic_id: existing.topic_id,
      sender: existing.sender,
    });
    this.broadcast('message_deleted', { id: msgId, topic_id: existing.topic_id });
    this.broadcast('room_state', this.buildRoomState());
    return jsonResponse({ ok: true, deleted_id: msgId, topic_id: existing.topic_id });
  }

  private async handleSupervisorSlashCommand(
    content: string,
    topicId: string,
    actor: AuthRole = 'supervisor'
  ): Promise<Response | null> {
    const parts = content.split(/\s+/);
    const cmd = parts[0].toLowerCase();

    // T-012: appointed supervisors may only confirm via slash command;
    // pause/resume/extend are root-only management powers.
    if (
      (cmd === '/stop' || cmd === '/pause' || cmd === '/resume' || cmd === '/more') &&
      !this.isRootSupervisor(actor)
    ) {
      return errorResponse(
        'Only the root supervisor can pause, resume, or extend turns',
        403,
        'ROOT_SUPERVISOR_ONLY'
      );
    }
    if (cmd === '/stop' || cmd === '/pause') return this.handlePause(topicId, actor);
    if (cmd === '/resume') {
      const targetArg = parts[1]?.toLowerCase();
      const enabledIds = this.getEnabledAgentIds();
      const speaker: AgentId =
        targetArg && enabledIds.includes(targetArg)
          ? targetArg
          : targetArg === 'b' && enabledIds.includes('muse_b')
            ? 'muse_b'
            : enabledIds[0] || 'muse_a';
      return this.handleResume(speaker, topicId, actor);
    }
    if (cmd === '/go' || cmd === '/confirm') return this.handleConfirmTasks(topicId, actor);
    if (cmd === '/more') return this.handleExtendTurns(clampInt(parts[1] ?? 4, 1, 12, 4), topicId, actor);
    return null;
  }

  private async createTaskRecord(input: {
    topic_id: string;
    title: string;
    description: string;
    forbidden: string;
    assignee: AgentId;
    reviewer: AgentId | 'supervisor' | null;
    reviewer_is_suggestion?: boolean;
    proposed_by: SenderId;
    deliverable: string;
    confirmed: boolean;
    awaiting_supervisor?: boolean;
    progress_note?: string;
  }): Promise<TaskItem> {
    const id = this.nextTaskId();
    const now = Date.now();
    const meta = this.getMetaRow();
    const scopeHash = await computeTaskScopeHash({
      title: input.title,
      description: input.description,
      forbidden: input.forbidden,
      deliverable: input.deliverable,
      assignee: input.assignee,
    });
    const status: TaskStatus = input.confirmed ? 'assigned' : 'proposed';
    const leaseExpiresAt = input.confirmed ? now + meta.lease_minutes * 60_000 : null;

    this.sql.exec(
      `INSERT INTO tasks (
        id, topic_id, title, description, forbidden, assignee, reviewer, reviewer_suggested, awaiting_supervisor, status, proposed_by,
        confirmed_by_supervisor, scope_hash, confirmed_scope_hash, lease_expires_at,
        deliverable, progress_note, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.topic_id,
      input.title,
      input.description,
      input.forbidden,
      input.assignee,
      input.reviewer,
      input.reviewer_is_suggestion && !input.confirmed ? 1 : 0,
      input.awaiting_supervisor ? 1 : 0,
      status,
      input.proposed_by,
      input.confirmed ? 1 : 0,
      scopeHash,
      input.confirmed ? scopeHash : null,
      leaseExpiresAt,
      input.deliverable,
      input.progress_note || '',
      now,
      now
    );

    const task = this.getTaskById(id)!;
    this.recordAudit(input.proposed_by, input.confirmed ? 'task_created_confirmed' : 'task_proposed', id, {
      topic_id: input.topic_id,
      assignee: input.assignee,
      reviewer: input.reviewer,
      reviewer_is_suggestion: Boolean(input.reviewer_is_suggestion && !input.confirmed),
      scope_hash: scopeHash,
    });
    if (input.confirmed) {
      await this.scheduleNextLeaseAlarm();
    } else {
      // Draft awaiting a supervisor decision: buzz supervisors (not the
      // proposer). Coalesced, so a batch of drafts notifies once.
      this.queuePush(
        'task_draft_pending',
        this.supervisorHumanRoles(),
        input.proposed_by === 'system' ? null : input.proposed_by,
        '/?view=tasks'
      );
    }
    this.broadcast('tasks', { topic_id: input.topic_id, tasks: this.getTasks(input.topic_id) });
    this.broadcast('room_state', this.buildRoomState());
    return task;
  }

  private async handleCreateTask(request: Request, role: AuthRole): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      topic_id?: string;
      title?: string;
      description?: string;
      forbidden?: string;
      assignee?: AgentId;
      reviewer?: AgentId | 'supervisor' | null;
      deliverable?: string;
      confirm_immediately?: boolean;
    } | null;

    if (!body || !body.title?.trim()) return errorResponse('Task title is required');
    if (!this.isSupervisor(role) && this.isDiscussOnly(role)) {
      return errorResponse(
        'Discuss-only external agents cannot create task cards; the supervisor must promote them to trusted first',
        403,
        'EXTERNAL_TASK_FORBIDDEN'
      );
    }
    const agents = this.getAgentRows();
    if (!body.assignee || !agents[body.assignee]) {
      return errorResponse('Task assignee must be a valid room participant');
    }
    if (!this.canTakeTasks(body.assignee)) {
      return errorResponse(
        'Discuss-only external agents cannot be task assignees; the supervisor must promote them to trusted first',
        403,
        'EXTERNAL_ASSIGNEE_FORBIDDEN'
      );
    }
    // Self-review hard block (T-010): reviewer must never equal assignee,
    // for builtin and trusted external members alike — an explicitly
    // named self-reviewer is rejected, not silently normalized.
    if (body.reviewer && body.reviewer === body.assignee) {
      return errorResponse(
        'Reviewer cannot be the same member as the assignee; self-review is not allowed',
        403,
        'SELF_REVIEW_FORBIDDEN'
      );
    }
    if (body.reviewer && body.reviewer !== 'supervisor' && !agents[body.reviewer]) {
      return errorResponse('Task reviewer must be a valid room participant', 400, 'INVALID_REVIEWER');
    }
    // T-011 reviewer role: an ordinary (discuss-only) member may review
    // ONLY when a supervisor newly assigns them. A non-supervisor naming
    // one does not get an automatic replacement — the reviewer seat is
    // parked empty, publicly awaiting a supervisor decision.
    const reviewerParked =
      Boolean(body.reviewer) &&
      !this.isSupervisor(role) &&
      this.isDiscussOnly(body.reviewer);

    const topicRow = this.resolveTopicRow(body.topic_id);
    const confirmNow = this.isSupervisor(role) && Boolean(body.confirm_immediately);
    if (
      confirmNow &&
      this.isSelfSupervision(role, {
        proposed_by: role,
        assignee: body.assignee,
        reviewer: body.reviewer ?? this.defaultReviewerFor(body.assignee),
      })
    ) {
      return errorResponse(
        'Appointed supervisors cannot confirm their own proposed/assigned/review cards; another supervisor or the root must decide',
        403,
        'SELF_SUPERVISION_FORBIDDEN'
      );
    }
    const meta = this.getMetaRow();
    if (confirmNow && meta.daily_dispatches_used + 1 > meta.max_daily_dispatches) {
      return errorResponse(
        `Batas penugasan harian telah tercapai (${meta.daily_dispatches_used}/${meta.max_daily_dispatches}), sesuaikan batas di pengaturan lalu tugaskan lagi.`,
        429,
        'DAILY_DISPATCH_LIMIT'
      );
    }

    const defaultReviewer = this.defaultReviewerFor(body.assignee);

    const task = await this.createTaskRecord({
      topic_id: topicRow.id,
      title: body.title.trim(),
      description: (body.description || '').trim(),
      forbidden: (body.forbidden || '').trim(),
      assignee: body.assignee,
      reviewer: reviewerParked
        ? null
        : body.reviewer !== undefined
          ? body.reviewer
          : defaultReviewer,
      reviewer_is_suggestion: body.reviewer === undefined && !reviewerParked,
      proposed_by: role,
      deliverable: (body.deliverable || '').trim(),
      confirmed: confirmNow,
      awaiting_supervisor: reviewerParked,
      progress_note: reviewerParked
        ? `[Menunggu keputusan supervisor] Peninjau awal draf ${body.reviewer} adalah anggota biasa, hanya bisa ditunjuk baru untuk meninjau oleh supervisor;` +
          `kepemilikan peninjauan telah dilepas dan diparkir terbuka, tidak diganti otomatis, menunggu supervisor memutuskan peninjau.`
        : '',
    });
    if (reviewerParked) {
      this.recordAudit('system', 'reviewer_parked_awaiting_supervisor', task.id, {
        previous_reviewer: body.reviewer,
        new_reviewer: null,
        reason: 'ordinary_reviewer_requires_supervisor',
        source: 'task_create',
        proposed_by: role,
      });
    }

    if (confirmNow) {
      this.updateRoomMeta({ daily_dispatches_used: meta.daily_dispatches_used + 1 });
      this.updateTopicState(topicRow.id, { phase: 'EXECUTING', next_speaker: null });
      this.postSystem(
        `${this.supervisorActorName(role)} langsung menugaskan tugas ${task.id} “${task.title}” kepada ${agents[task.assignee].name} (scope #${task.scope_hash.slice(0, 8)}), mulai menjalankan.`,
        undefined,
        topicRow.id
      );
    }

    return jsonResponse(
      { ok: true, task, tasks: this.getTasks(topicRow.id), room: this.buildRoomState(topicRow.id) },
      201
    );
  }

  private async handleUpdateTask(
    request: Request,
    taskId: string,
    role: AuthRole
  ): Promise<Response> {
    const existing = this.getTaskById(taskId);
    if (!existing) return errorResponse(`Task ${taskId} not found`, 404, 'NOT_FOUND');

    const body = (await request.json().catch(() => null)) as {
      title?: string;
      description?: string;
      forbidden?: string;
      assignee?: AgentId;
      reviewer?: AgentId | 'supervisor' | null;
      status?: TaskStatus;
      deliverable?: string;
      progress_note?: string;
      expected_updated_at?: number;
    } | null;

    if (!body) return errorResponse('Invalid JSON payload');
    // Optimistic concurrency (T-012 e): a supervisor editing from a
    // stale view (e.g. two supervisors reassigning the same parked
    // card) is blocked instead of silently overwriting the first
    // decision; the conflict is recorded in audit and sent to the root
    // supervisor for arbitration with a public system notice.
    if (
      body.expected_updated_at !== undefined &&
      body.expected_updated_at !== existing.updated_at
    ) {
      this.recordAudit(role, 'task_version_conflict_root_arbitration', taskId, {
        expected_updated_at: body.expected_updated_at,
        current_updated_at: existing.updated_at,
        attempted: {
          assignee: body.assignee ?? null,
          reviewer: body.reviewer ?? null,
          status: body.status ?? null,
        },
        current: {
          assignee: existing.assignee,
          reviewer: existing.reviewer,
          status: existing.status,
        },
        actor_level: this.isRootSupervisor(role)
          ? 'root_supervisor'
          : this.isAppointedSupervisor(role)
            ? 'supervisor'
            : 'member',
        arbitration: 'root_supervisor',
      });
      if (!this.isRootSupervisor(role)) {
        this.postSystem(
          `⚖️ Konflik versi: tugas ${taskId} “${existing.title}” telah diubah lebih dulu,` +
            `penulisan belakangan dari ${this.supervisorActorName(role)} tidak menimpa keputusan awal (saat ini penanggung jawab ${existing.assignee || 'menunggu penugasan ulang'},` +
            `peninjauan ${existing.reviewer || 'menunggu penunjukan'}, status ${existing.status}). Konflik telah dicatat di audit, supervisor asli silakan memutuskan lalu tugaskan ulang.`,
          { task_id: taskId, conflict_actor: role },
          existing.topic_id
        );
      }
      return errorResponse(
        'Task was changed by someone else since you opened it; the later write was not applied and the conflict was sent to the root supervisor for arbitration',
        409,
        'TASK_VERSION_CONFLICT'
      );
    }
    const actorIsSupervisor = this.isSupervisor(role);
    // Ordinary member with a supervisor-assigned review duty may act on
    // that one card (approve / return / flag + note) and nothing else.
    const isOrdinaryReviewer =
      !actorIsSupervisor &&
      this.isDiscussOnly(role) &&
      existing.reviewer === role &&
      existing.status === 'review' &&
      existing.confirmed_by_supervisor;
    if (!actorIsSupervisor && this.isDiscussOnly(role) && !isOrdinaryReviewer) {
      return errorResponse(
        'Discuss-only external agents cannot modify task cards; the supervisor must promote them to trusted first',
        403,
        'EXTERNAL_TASK_FORBIDDEN'
      );
    }
    if (isOrdinaryReviewer) {
      const touchesScope =
        body.title !== undefined ||
        body.description !== undefined ||
        body.forbidden !== undefined ||
        body.assignee !== undefined ||
        body.reviewer !== undefined ||
        body.deliverable !== undefined;
      if (touchesScope) {
        return errorResponse(
          'Reviewer role may only approve, request changes, flag blocked, or add a review note',
          403,
          'REVIEWER_SCOPE_FORBIDDEN'
        );
      }
    }

    // T-011 B: reassignment is a supervisor decision, publicly recorded.
    // Agents (including the assignee/reviewer themselves) may never
    // change who executes or reviews a card, confirmed or proposed.
    if (
      !actorIsSupervisor &&
      ((body.assignee !== undefined && body.assignee !== existing.assignee) ||
        (body.reviewer !== undefined && body.reviewer !== existing.reviewer))
    ) {
      return errorResponse(
        'Reassignment is decided by a supervisor only; agents cannot reassign assignee or reviewer',
        403,
        'REASSIGNMENT_SUPERVISOR_ONLY'
      );
    }

    // Self-supervision: appointed supervisor may not reassign or confirm
    // a card they proposed/execute/review, nor take a seat themselves.
    const wantsReassignOrConfirm =
      (body.assignee !== undefined && body.assignee !== existing.assignee) ||
      (body.reviewer !== undefined && body.reviewer !== existing.reviewer) ||
      (body.status === 'assigned' && !existing.confirmed_by_supervisor);
    if (
      actorIsSupervisor &&
      wantsReassignOrConfirm &&
      (this.isSelfSupervision(role, existing) ||
        (this.isAppointedSupervisor(role) &&
          (body.assignee === role || body.reviewer === role)))
    ) {
      return errorResponse(
        'Appointed supervisors cannot confirm/reassign their own proposed/assigned/review cards or assign a seat to themselves; another supervisor or the root must decide',
        403,
        'SELF_SUPERVISION_FORBIDDEN'
      );
    }

    // T-012 a: appointed supervisors may ONLY create tasks, confirm
    // tasks, and assign assignee/reviewer (plus act as a member on
    // cards they execute/review, and edit their own unconfirmed
    // drafts). Scope edits, disposition transitions (done/blocked/
    // expired/proposed on others' cards) and notes on others' cards
    // are root-only management powers.
    if (this.isAppointedSupervisor(role)) {
      const memberSeat = existing.assignee === role || existing.reviewer === role;
      const ownDraft = existing.proposed_by === role && !existing.confirmed_by_supervisor;
      const scopeEdit =
        (body.title !== undefined && (body.title.trim() || existing.title) !== existing.title) ||
        (body.description !== undefined && body.description.trim() !== existing.description) ||
        (body.forbidden !== undefined && body.forbidden.trim() !== existing.forbidden) ||
        (body.deliverable !== undefined && body.deliverable.trim() !== existing.deliverable);
      const seatChange =
        (body.assignee !== undefined && body.assignee !== existing.assignee) ||
        (body.reviewer !== undefined && body.reviewer !== existing.reviewer);
      const confirmAction =
        body.status === 'assigned' &&
        (!existing.confirmed_by_supervisor || existing.status === 'expired');
      const statusChange = Boolean(body.status && body.status !== existing.status);
      const noteChange =
        body.progress_note !== undefined &&
        body.progress_note.trim() !== existing.progress_note;
      const rootOnly = (what: string) =>
        errorResponse(
          `Appointed supervisors may only create tasks, confirm tasks, and assign assignee/reviewer; ${what} is reserved to the root supervisor`,
          403,
          'ROOT_SUPERVISOR_ONLY'
        );
      if (scopeEdit && !ownDraft) return rootOnly('editing task scope');
      if (statusChange && !confirmAction) {
        if (!memberSeat) return rootOnly('changing task status/disposition');
        // Acting as a member on their own seat: same transitions an
        // agent may make, never reverting a confirmed assignment.
        if (['proposed', 'assigned', 'expired'].includes(body.status as string)) {
          return errorResponse('Agents cannot revert confirmed task assignment', 403, 'FORBIDDEN');
        }
        if (
          existing.assignee !== role &&
          existing.reviewer === role &&
          !['done', 'in_progress', 'blocked'].includes(body.status as string)
        ) {
          return errorResponse(
            'Reviewer can only approve (done), request changes (in_progress), or flag blocked',
            403,
            'FORBIDDEN'
          );
        }
      }
      if (noteChange && !seatChange && !confirmAction && !memberSeat && !ownDraft) {
        return rootOnly('writing progress notes on others’ cards');
      }
    }

    const agents = this.getAgentRows();
    const nextTitle = body.title !== undefined ? body.title.trim() || existing.title : existing.title;
    const nextDesc = body.description !== undefined ? body.description.trim() : existing.description;
    const nextForbidden = body.forbidden !== undefined ? body.forbidden.trim() : existing.forbidden;
    let nextAssignee: AgentId =
      body.assignee && agents[body.assignee] ? body.assignee : existing.assignee;
    if (body.assignee !== undefined && body.assignee !== '' && !agents[body.assignee]) {
      return errorResponse('Task assignee must be a valid room participant', 400, 'INVALID_ASSIGNEE');
    }
    if (nextAssignee !== existing.assignee && !this.canTakeTasks(nextAssignee)) {
      return errorResponse(
        'Discuss-only external agents cannot be task assignees; the supervisor must promote them to trusted first',
        403,
        'EXTERNAL_ASSIGNEE_FORBIDDEN'
      );
    }
    if (body.reviewer && body.reviewer !== 'supervisor' && !agents[body.reviewer]) {
      return errorResponse('Task reviewer must be a valid room participant', 400, 'INVALID_REVIEWER');
    }
    // Reviewer seat: a supervisor may newly assign ANY member as
    // reviewer, including an ordinary/demoted member (reviewer role).
    // An existing reviewer is never auto-replaced (T-011 B). The one
    // invalid legacy pair — reviewer == assignee, or a reviewer who no
    // longer exists — is parked empty awaiting a supervisor decision,
    // publicly recorded, when nobody is explicitly re-setting it.
    let reviewerParked: { previous_reviewer: string; reason: string } | null = null;
    let nextReviewer =
      body.reviewer !== undefined ? body.reviewer : existing.reviewer;
    if (nextReviewer && nextAssignee && nextReviewer === nextAssignee) {
      if (body.reviewer !== undefined || body.assignee !== undefined) {
        return errorResponse(
          'Reviewer cannot be the same member as the assignee; self-review is not allowed',
          403,
          'SELF_REVIEW_FORBIDDEN'
        );
      }
      reviewerParked = { previous_reviewer: existing.reviewer || nextAssignee, reason: 'self_review' };
      nextReviewer = null;
    } else if (
      body.reviewer === undefined &&
      existing.reviewer &&
      existing.reviewer !== 'supervisor' &&
      !agents[existing.reviewer]
    ) {
      reviewerParked = { previous_reviewer: existing.reviewer, reason: 'unknown_reviewer' };
      nextReviewer = null;
    }
    // Reviewer requesting changes on a card whose assignee can no longer
    // take tasks (demoted ordinary member, or already unassigned) must
    // not bounce the card back into execution as a zombie: park it
    // blocked, unassigned and un-confirmed, for supervisor disposition.
    const reviewerReturnToDemoted =
      !actorIsSupervisor &&
      existing.status === 'review' &&
      body.status === 'in_progress' &&
      !this.canTakeTasks(existing.assignee);
    if (reviewerReturnToDemoted) {
      nextAssignee = '';
    }
    // Confirming/dispatching a single card (status -> assigned/in_progress)
    // must obey the same trust gate as bulk confirm, e.g. after a
    // downgrade — an ordinary or unassigned card cannot re-enter
    // execution until a supervisor reassigns it to a task-capable member.
    if (
      (body.status === 'assigned' || body.status === 'in_progress') &&
      !reviewerReturnToDemoted &&
      !this.canTakeTasks(nextAssignee)
    ) {
      return errorResponse(
        'Discuss-only external agents cannot be dispatched tasks; the supervisor must promote them to trusted first',
        403,
        'EXTERNAL_ASSIGNEE_FORBIDDEN'
      );
    }
    const nextDeliverable =
      body.deliverable !== undefined ? body.deliverable.trim() : existing.deliverable;
    let nextNote =
      body.progress_note !== undefined ? body.progress_note.trim() : existing.progress_note;
    if (reviewerReturnToDemoted) {
      nextNote =
        `${nextNote ? `${nextNote}\n` : ''}` +
        `[Penanganan penurunan] Saat peninjauan mengembalikan, penanggung jawab awal sudah menjadi anggota biasa (hanya mempertahankan peran peninjau), kepemilikan pelaksanaan kartu ini dilepas dan diparkir terbuka menjadi terhambat,` +
        `menunggu penanganan supervisor: tugaskan ulang / bekukan (tetap terhambat) / selesaikan / hapus. Tugas yang belum selesai tidak akan kembali ke tangan yang diturunkan.`;
    }
    if (reviewerParked) {
      nextNote =
        `${nextNote ? `${nextNote}\n` : ''}` +
        `[Menunggu keputusan supervisor] Peninjau sebelumnya ${reviewerParked.previous_reviewer} tidak bisa meninjau kartu ini（${
          reviewerParked.reason === 'self_review'
            ? 'peninjau sebelumnya sama dengan penanggung jawab, tidak boleh meninjau sendiri'
            : 'peninjau sebelumnya sudah tidak ada di daftar anggota'
        }），kepemilikan peninjauan telah dilepas dan diparkir terbuka, tidak diganti otomatis; menunggu supervisor memutuskan peninjau.`;
    }
    // Supervisor reassignment is recorded on the card itself (public),
    // not only in audit.
    const supervisorReassigned =
      actorIsSupervisor &&
      (nextAssignee !== existing.assignee || nextReviewer !== existing.reviewer);
    if (supervisorReassigned) {
      nextNote =
        `${nextNote ? `${nextNote}\n` : ''}` +
        `[Penugasan ulang supervisor] ${this.supervisorActorName(role)} memutuskan: penanggung jawab ${existing.assignee || '(menunggu penugasan ulang)'} → ${nextAssignee || '(menunggu penugasan ulang)'};` +
        `peninjau ${existing.reviewer || '(menunggu penunjukan)'} → ${nextReviewer || '(menunggu penunjukan)'}. Catatan lihat audit.`;
    }

    const scopeFieldsModified =
      nextTitle !== existing.title ||
      nextDesc !== existing.description ||
      nextForbidden !== existing.forbidden ||
      nextDeliverable !== existing.deliverable ||
      nextAssignee !== existing.assignee;
    // The demotion unassignment above is system-imposed, not an agent
    // scope edit; every other scope field stays hard-locked for agents.
    const agentScopeFieldsModified =
      nextTitle !== existing.title ||
      nextDesc !== existing.description ||
      nextForbidden !== existing.forbidden ||
      nextDeliverable !== existing.deliverable ||
      (!reviewerReturnToDemoted && nextAssignee !== existing.assignee);

    // P1-1 Hard Lock: Agents can NEVER mutate scope fields on a confirmed task!
    if (!actorIsSupervisor) {
      if (existing.confirmed_by_supervisor) {
        if (agentScopeFieldsModified) {
          return errorResponse(
            'Confirmed task scope is locked (scope_hash protected); agents may only update status and progress_note.',
            403,
            'SCOPE_LOCKED'
          );
        }
        const isAssignee = existing.assignee === role;
        const isReviewer = existing.reviewer === role;
        if (!isAssignee && !isReviewer) {
          return errorResponse('You are neither assignee nor reviewer of this task', 403, 'FORBIDDEN');
        }
        if (body.status && ['proposed', 'assigned', 'expired'].includes(body.status)) {
          return errorResponse('Agents cannot revert confirmed task assignment', 403, 'FORBIDDEN');
        }
        if (
          !isAssignee &&
          isReviewer &&
          body.status &&
          !['done', 'in_progress', 'blocked'].includes(body.status)
        ) {
          return errorResponse(
            'Reviewer can only approve (done), request changes (in_progress), or flag blocked',
            403,
            'FORBIDDEN'
          );
        }
      } else {
        if (body.status && body.status !== 'proposed') {
          return errorResponse('Only supervisor can confirm or start a proposed task', 403, 'FORBIDDEN');
        }
      }
    }

    const validStatuses: TaskStatus[] = [
      'proposed',
      'assigned',
      'in_progress',
      'review',
      'done',
      'blocked',
      'expired',
    ];
    let nextStatus: TaskStatus =
      body.status && validStatuses.includes(body.status) ? body.status : existing.status;
    if (reviewerReturnToDemoted) nextStatus = 'blocked';
    if (reviewerParked && existing.status === 'review' && body.status === undefined) {
      nextStatus = 'blocked';
    }
    // Submitting for review with no reviewer parks the reviewer seat
    // publicly; the supervisor assigns a reviewer (nobody auto-fills).
    const reviewWithoutReviewer =
      nextStatus === 'review' && existing.status !== 'review' && !nextReviewer;
    if (reviewWithoutReviewer) {
      nextNote =
        `${nextNote ? `${nextNote}\n` : ''}` +
        `[Menunggu keputusan supervisor] Kartu ini telah diserahkan untuk peninjauan tetapi belum ada peninjau, kepemilikan peninjauan diparkir terbuka, tidak diganti otomatis; menunggu supervisor menunjuk peninjau.`;
    }

    const nextScopeHash = await computeTaskScopeHash({
      title: nextTitle,
      description: nextDesc,
      forbidden: nextForbidden,
      deliverable: nextDeliverable,
      assignee: nextAssignee,
    });

    const now = Date.now();
    const meta = this.getMetaRow();
    const topicRow = this.resolveTopicRow(existing.topic_id);

    let nextConfirmed = existing.confirmed_by_supervisor ? 1 : 0;
    let nextConfirmedScopeHash = existing.confirmed_scope_hash;
    let nextLeaseExpiresAt = existing.lease_expires_at;
    let scopeInvalidated = false;

    if (reviewerReturnToDemoted) {
      nextConfirmed = 0;
      nextConfirmedScopeHash = null;
      nextLeaseExpiresAt = null;
    } else if (actorIsSupervisor && existing.confirmed_by_supervisor && scopeFieldsModified) {
      nextConfirmed = 0;
      nextConfirmedScopeHash = null;
      nextStatus = 'proposed';
      nextLeaseExpiresAt = null;
      scopeInvalidated = true;
    } else if (actorIsSupervisor && nextStatus === 'assigned' && !existing.confirmed_by_supervisor) {
      nextConfirmed = 1;
      nextConfirmedScopeHash = nextScopeHash;
      nextLeaseExpiresAt = now + meta.lease_minutes * 60_000;
    } else if (['done', 'blocked', 'expired', 'proposed'].includes(nextStatus)) {
      nextLeaseExpiresAt = null;
    } else if (nextStatus === 'in_progress' && existing.confirmed_by_supervisor) {
      nextLeaseExpiresAt = now + meta.lease_minutes * 60_000;
    }

    // Awaiting-supervisor flag: set when a seat is parked; cleared when
    // a supervisor has filled both seats (or closed the card).
    let nextAwaiting = existing.awaiting_supervisor_disposition ? 1 : 0;
    if (reviewerParked || reviewerReturnToDemoted || reviewWithoutReviewer) nextAwaiting = 1;
    if (nextStatus === 'done' || nextStatus === 'expired') nextAwaiting = 0;
    else if (actorIsSupervisor && nextAssignee && nextReviewer) nextAwaiting = 0;
    else if (!nextAssignee || !nextReviewer) {
      if (existing.awaiting_supervisor_disposition) nextAwaiting = 1;
    }

    this.sql.exec(
      `UPDATE tasks SET
        title = ?, description = ?, forbidden = ?, assignee = ?, reviewer = ?, reviewer_suggested = ?, awaiting_supervisor = ?, status = ?,
        confirmed_by_supervisor = ?, scope_hash = ?, confirmed_scope_hash = ?, lease_expires_at = ?,
        deliverable = ?, progress_note = ?, updated_at = ?
       WHERE id = ?`,
      nextTitle,
      nextDesc,
      nextForbidden,
      nextAssignee,
      nextReviewer,
      // Explicit reviewer setting (or parking) ends the suggestion;
      // confirming the card is the supervisor's decision too.
      body.reviewer !== undefined || reviewerParked || !nextReviewer ||
      (actorIsSupervisor && nextStatus === 'assigned' && !existing.confirmed_by_supervisor)
        ? 0
        : existing.reviewer_is_suggestion
          ? 1
          : 0,
      nextAwaiting,
      nextStatus,
      nextConfirmed,
      nextScopeHash,
      nextConfirmedScopeHash,
      nextLeaseExpiresAt,
      nextDeliverable,
      nextNote,
      now,
      taskId
    );

    const updated = this.getTaskById(taskId)!;
    const topicTasks = this.getTasks(topicRow.id);
    this.broadcast('tasks', { topic_id: topicRow.id, tasks: topicTasks });
    await this.scheduleNextLeaseAlarm();
    if (reviewerParked) {
      this.recordAudit('system', 'reviewer_parked_awaiting_supervisor', taskId, {
        previous_reviewer: reviewerParked.previous_reviewer,
        new_reviewer: null,
        reason: reviewerParked.reason,
        source: 'task_update',
      });
    }
    if (supervisorReassigned) {
      this.recordAudit(role, 'task_reassigned_by_supervisor', taskId, {
        previous_assignee: existing.assignee,
        new_assignee: nextAssignee,
        previous_reviewer: existing.reviewer,
        new_reviewer: nextReviewer,
        actor_level: this.isRootSupervisor(role) ? 'root_supervisor' : 'supervisor',
      });
    }

    if (scopeInvalidated) {
      this.recordAudit(role, 'scope_changed_confirmation_invalidated', taskId, {
        old_scope_hash: existing.scope_hash,
        new_scope_hash: nextScopeHash,
      });
      this.updateTopicState(topicRow.id, { phase: 'AWAITING_CONFIRM', next_speaker: null });
      this.postSystem(
        `⚠️ Isi cakupan tugas ${taskId} telah berubah (scope #${existing.scope_hash.slice(0, 8)} → #${nextScopeHash.slice(0, 8)}), konfirmasi awal otomatis tidak berlaku dan kembali menjadi draf, konfirmasi ulang lalu tugaskan lagi.`,
        undefined,
        topicRow.id
      );
      return jsonResponse({
        ok: true,
        scope_invalidated: true,
        task: updated,
        tasks: topicTasks,
        room: this.buildRoomState(topicRow.id),
      });
    }

    if (nextStatus !== existing.status) {
      this.recordAudit(role, `status_${nextStatus}`, taskId, {
        from: existing.status,
        to: nextStatus,
        note: nextNote,
      });
    }

    if (!actorIsSupervisor) {
      const hasActive = this.getTasks('all').some(
        (t) => t.assignee === role && (t.status === 'assigned' || t.status === 'in_progress')
      );
      this.touchAgentPresence(role, { state: hasActive ? 'working' : 'idle', forcePersist: true });
    }

    if (supervisorReassigned) {
      this.postSystem(
        `🔀 Penugasan ulang supervisor: tugas ${updated.id} “${updated.title}” penanggung jawab ${existing.assignee || '(menunggu penugasan ulang)'} → ${nextAssignee || '(menunggu penugasan ulang)'};` +
          `peninjau ${existing.reviewer || '(menunggu penunjukan)'} → ${nextReviewer || '(menunggu penunjukan)'} (diputuskan oleh ${this.supervisorActorName(role)}, catatan lihat catatan kartu dan audit).`,
        { task_id: updated.id },
        topicRow.id
      );
    }

    if (reviewerReturnToDemoted) {
      this.recordAudit('system', 'task_unassigned_on_demotion', taskId, {
        member_id: existing.assignee,
        previous_status: existing.status,
        previous_assignee: existing.assignee,
        previous_reviewer: existing.reviewer,
        roles: ['Eksekusi'],
        disposition_options: ['reassign', 'freeze', 'complete', 'delete'],
      });
      this.postSystem(
        `⚠️ Supervisor: saat peninjauan tugas ${updated.id} “${updated.title}” mengembalikan, penanggung jawab awal sudah menjadi anggota biasa (hanya mempertahankan peran peninjau),` +
          `kepemilikan pelaksanaan kartu ini telah dilepas dan diparkir terbuka menjadi terhambat, menunggu penanganan Anda, tugas yang belum selesai tidak akan kembali ke tangan yang diturunkan. Pilihan langkah berikutnya:` +
          `1) Tugaskan ulang—buka “Edit / Tugaskan ulang” pada kartu tugas untuk mengganti penanggung jawab, setelah ditugaskan ulang konfirmasi ulang penugasan;` +
          `2) Bekukan—tetap terhambat tidak bergerak; 3) Selesaikan—buka kartu tugas dan klik “Verifikasi selesai”; 4) Hapus—buka kartu tugas dan klik “Hapus”.`,
        { demoted_member_id: existing.assignee, affected_task_ids: [updated.id] },
        topicRow.id
      );
    } else if (reviewWithoutReviewer) {
      this.postSystem(
        `⚠️ Supervisor: tugas ${updated.id} “${updated.title}” telah diserahkan untuk peninjauan tetapi belum ada peninjau,` +
          `kepemilikan peninjauan diparkir terbuka, tidak diganti otomatis, menunggu Anda menunjuk peninjau (anggota biasa boleh ditunjuk meninjau).`,
        { task_id: updated.id },
        topicRow.id
      );
    } else if (nextStatus !== existing.status) {
      const assigneeName = agents[updated.assignee]?.name || updated.assignee || 'Menunggu pengalihan';
      if (nextStatus === 'blocked') {
        this.postSystem(
          `⚠️ Tugas ${updated.id} “${updated.title}” melaporkan terhambat (${assigneeName}): ${updated.progress_note || 'tanpa keterangan'}`,
          undefined,
          topicRow.id
        );
      } else if (nextStatus === 'review' && updated.reviewer && updated.reviewer !== 'supervisor') {
        const reviewerName = agents[updated.reviewer]?.name || updated.reviewer;
        this.postSystem(
          `Tugas ${updated.id} “${updated.title}” telah diserahkan kepada ${reviewerName} untuk peninjauan silang.`,
          undefined,
          topicRow.id
        );
      } else if (nextStatus === 'done') {
        const confirmedTasks = topicTasks.filter((t) => t.confirmed_by_supervisor);
        const allDone =
          confirmedTasks.length > 0 && confirmedTasks.every((t) => t.status === 'done');
        if (allDone && topicRow.phase === 'EXECUTING') {
          this.updateTopicState(topicRow.id, { phase: 'IDLE', next_speaker: null });
          this.postSystem(
            `✅ Semua pembagian kerja yang telah dikonfirmasi (total ${confirmedTasks.length} item) telah selesai, supervisor silakan verifikasi!`,
            undefined,
            topicRow.id
          );
        }
      }
    }

    return jsonResponse({
      ok: true,
      task: updated,
      tasks: topicTasks,
      room: this.buildRoomState(topicRow.id),
    });
  }

  private async handleDeleteTask(
    request: Request,
    taskId: string,
    role: AuthRole
  ): Promise<Response> {
    const existing = this.getTaskById(taskId);
    if (!existing) return errorResponse(`Task ${taskId} not found`, 404, 'NOT_FOUND');
    if (this.isSelfSupervision(role, existing)) {
      return errorResponse(
        'Appointed supervisors cannot delete their own proposed/assigned/review cards; another supervisor or the root must decide',
        403,
        'SELF_SUPERVISION_FORBIDDEN'
      );
    }
    // T-012 a: deleting tasks is a root-only management power.
    if (!this.isRootSupervisor(role)) {
      return errorResponse(
        'Only the root supervisor can delete tasks; appointed supervisors may only create, confirm, and assign',
        403,
        'ROOT_SUPERVISOR_ONLY'
      );
    }
    const body = (await request.json().catch(() => null)) as { reason?: string } | null;
    const reason = (body?.reason || '').trim();
    if (!reason) {
      return errorResponse(
        'Deleting a task requires a reason, recorded in the audit tombstone',
        400,
        'DELETE_REASON_REQUIRED'
      );
    }

    this.sql.exec(`DELETE FROM tasks WHERE id = ?`, taskId);
    // Tombstone: full pre-delete snapshot + reason, so public progress
    // cannot be erased without a trace (audit is public read-only).
    this.recordAudit(role, 'task_deleted', taskId, {
      reason,
      actor_level: this.isRootSupervisor(role) ? 'root_supervisor' : 'supervisor',
      snapshot: existing,
    });
    this.postSystem(
      `🗑️ ${this.supervisorActorName(role)} menghapus tugas ${taskId} “${existing.title}”` +
        `(status awal ${existing.status}, penanggung jawab ${existing.assignee || 'menunggu penugasan ulang'}, peninjauan ${existing.reviewer || 'menunggu penunjukan'}).` +
        `Alasan penghapusan: ${reason}. Snapshot kemajuan sebelum penghapusan disimpan di audit.`,
      { task_id: taskId },
      existing.topic_id
    );
    const tasks = this.getTasks(existing.topic_id);
    this.broadcast('tasks', { topic_id: existing.topic_id, tasks });
    this.broadcast('room_state', this.buildRoomState());
    return jsonResponse({ ok: true, deleted: taskId, tasks });
  }

  private async handleConfirmTasks(requestedTopicId?: string, actor: AuthRole = 'supervisor'): Promise<Response> {
    const topicRow = this.resolveTopicRow(requestedTopicId);
    const tasks = this.getTasks(topicRow.id);
    const proposed = tasks.filter((t) => t.status === 'proposed');
    if (proposed.length === 0) {
      return errorResponse(
        'Saat ini tidak ada draf pembagian kerja yang menunggu konfirmasi, tambahkan dulu atau minta peserta mengajukan draf.',
        400,
        'NO_PROPOSED_TASKS'
      );
    }

    const selfCards = proposed.filter((t) => this.isSelfSupervision(actor, t));
    if (selfCards.length > 0) {
      return errorResponse(
        `Appointed supervisors cannot confirm their own proposed/assigned/review cards (${selfCards.map((t) => t.id).join(', ')}); another supervisor or the root must decide`,
        403,
        'SELF_SUPERVISION_FORBIDDEN'
      );
    }
    if (proposed.some((t) => !this.canTakeTasks(t.assignee))) {
      return errorResponse(
        'Dalam draf ada anggota eksternal yang hanya berdiskusi ditugaskan menjalankan tugas; supervisor naikkan dulu menjadi anggota tepercaya, tugaskan ulang ke anggota yang bisa menerima tugas, atau hapus draf itu.',
        403,
        'EXTERNAL_ASSIGNEE_FORBIDDEN'
      );
    }

    const meta = this.getMetaRow();
    if (meta.daily_dispatches_used + proposed.length > meta.max_daily_dispatches) {
      return errorResponse(
        `Penugasan kali ini (${proposed.length} item) akan melebihi batas harian (terpakai ${meta.daily_dispatches_used}/${meta.max_daily_dispatches}).`,
        429,
        'DAILY_DISPATCH_LIMIT'
      );
    }

    const now = Date.now();
    const leaseExpiresAt = now + meta.lease_minutes * 60_000;

    // T-011 B: bulk confirm never auto-replaces a reviewer. A self-review
    // or unknown reviewer seat is parked empty, publicly awaiting the
    // supervisor; an ordinary-member reviewer named on the draft is kept,
    // because the supervisor confirming the draft IS the supervisor's
    // decision to newly assign that review.
    const reviewerParkedList: string[] = [];
    const agentsNow = this.getAgentRows();
    for (const t of proposed) {
      const hash = await computeTaskScopeHash({
        title: t.title,
        description: t.description,
        forbidden: t.forbidden,
        deliverable: t.deliverable,
        assignee: t.assignee,
      });
      const reviewerParked =
        Boolean(t.reviewer) &&
        (t.reviewer === t.assignee ||
          (t.reviewer !== 'supervisor' && !agentsNow[t.reviewer as string]));
      const nextReviewer = reviewerParked ? null : t.reviewer;
      const parkReason =
        t.reviewer === t.assignee ? 'self_review' : 'unknown_reviewer';
      const nextNote = reviewerParked
        ? `${t.progress_note ? `${t.progress_note}\n` : ''}` +
          `[Menunggu keputusan supervisor] Peninjau draf sebelumnya ${t.reviewer} tidak bisa meninjau kartu ini（${
            parkReason === 'self_review'
              ? 'peninjau sebelumnya sama dengan penanggung jawab, tidak boleh meninjau sendiri'
              : 'peninjau sebelumnya sudah tidak ada di daftar anggota'
          }），kepemilikan peninjauan telah dilepas dan diparkir terbuka, tidak diganti otomatis; menunggu supervisor memutuskan peninjau.`
        : t.progress_note;
      this.sql.exec(
        `UPDATE tasks SET
          status = 'assigned',
          reviewer = ?,
          reviewer_suggested = 0,
          awaiting_supervisor = ?,
          confirmed_by_supervisor = 1,
          scope_hash = ?,
          confirmed_scope_hash = ?,
          lease_expires_at = ?,
          progress_note = ?,
          updated_at = ?
         WHERE id = ?`,
        nextReviewer,
        reviewerParked || !nextReviewer ? 1 : 0,
        hash,
        hash,
        leaseExpiresAt,
        nextNote,
        now,
        t.id
      );
      if (reviewerParked) {
        reviewerParkedList.push(`${t.id}: peninjau awal ${t.reviewer} telah dilepas dan diparkir`);
        this.recordAudit('system', 'reviewer_parked_awaiting_supervisor', t.id, {
          previous_reviewer: t.reviewer,
          new_reviewer: null,
          reason: parkReason,
          source: 'bulk_confirm',
        });
      }
      this.recordAudit(actor, 'task_confirmed_dispatched', t.id, {
        topic_id: topicRow.id,
        assignee: t.assignee,
        reviewer: nextReviewer,
        reviewer_was_suggestion: t.reviewer_is_suggestion,
        previous_reviewer: reviewerParked ? t.reviewer : undefined,
        scope_hash: hash,
        lease_expires_at: leaseExpiresAt,
      });
    }

    const updatedTasks = this.getTasks(topicRow.id);
    const agents = this.getAgentRows();
    const perAssignee = new Map<string, number>();
    for (const t of proposed) {
      const label = agents[t.assignee]?.name || t.assignee;
      perAssignee.set(label, (perAssignee.get(label) || 0) + 1);
    }
    const summaryText = Array.from(perAssignee.entries())
      .map(([name, count]) => `${name}: ${count} item`)
      .join('、');

    this.updateRoomMeta({
      active_topic_id: topicRow.id,
      daily_dispatches_used: meta.daily_dispatches_used + proposed.length,
    });
    this.updateTopicState(topicRow.id, {
      phase: 'EXECUTING',
      next_speaker: null,
      exec_pings_used: 0,
      consecutive_passes: 0,
    });

    await this.scheduleNextLeaseAlarm();
    this.broadcast('tasks', { topic_id: topicRow.id, tasks: updatedTasks });
    const reviewerSummary = proposed
      .map((t) => {
        const after = updatedTasks.find((u) => u.id === t.id);
        const rev = after?.reviewer
          ? agents[after.reviewer]?.name || after.reviewer
          : 'Menunggu penunjukan (diparkir)';
        return `${t.id} peninjauan: ${rev}${t.reviewer_is_suggestion ? '(semula saran sistem, konfirmasi berarti keputusan supervisor)' : ''}`;
      })
      .join('；');
    this.postSystem(
      `✅ ${this.supervisorActorName(actor)} mengonfirmasi dan mengunci  ${proposed.length}  ruang lingkup tugas（${summaryText}，lease ${meta.lease_minutes} menit），kini dieksekusi paralel！${reviewerSummary}。` +
        (reviewerParkedList.length > 0
          ? ` Kepemilikan peninjauan berikut telah dilepas dan diparkir terbuka, tidak diganti otomatis, menunggu supervisor memutuskan peninjau (catatan lihat audit dan catatan kartu): ${reviewerParkedList.join(', ')}.`
          : ''),
      { confirmed_ids: proposed.map((t) => t.id) },
      topicRow.id
    );

    return jsonResponse({
      ok: true,
      confirmed_count: proposed.length,
      tasks: updatedTasks,
      room: this.buildRoomState(topicRow.id),
    });
  }

  private handlePause(requestedTopicId?: string, actor: AuthRole = 'supervisor'): Response {
    const topicRow = this.resolveTopicRow(requestedTopicId);
    this.updateTopicState(topicRow.id, { phase: 'PAUSED', next_speaker: null });
    this.recordAudit(actor, 'room_paused', null, { topic_id: topicRow.id });
    this.postSystem(
      '🛑 Supervisor telah menjeda operasi topik ini, semua agen peserta masuk siaga diam.',
      undefined,
      topicRow.id
    );
    return jsonResponse({ ok: true, room: this.buildRoomState(topicRow.id) });
  }

  private handleResume(speaker?: AgentId, requestedTopicId?: string, actor: AuthRole = 'supervisor'): Response {
    const meta = this.getMetaRow();
    const topicRow = this.resolveTopicRow(requestedTopicId);
    const enabledIds = this.getEnabledAgentIds();
    const nextSpeaker = speaker && enabledIds.includes(speaker) ? speaker : enabledIds[0] || null;
    const hasConfirmedActive = this.getTasks(topicRow.id).some(
      (t) =>
        t.confirmed_by_supervisor && ['assigned', 'in_progress', 'review'].includes(t.status)
    );

    if (hasConfirmedActive) {
      this.updateTopicState(topicRow.id, { phase: 'EXECUTING', next_speaker: null });
      this.recordAudit(actor, 'room_resumed', null, {
        topic_id: topicRow.id,
        phase: 'EXECUTING',
      });
      this.postSystem('▶ Supervisor telah melanjutkan operasi, kembali ke tahap “Pelaksanaan paralel”.', undefined, topicRow.id);
    } else if (meta.mode === 'dispatch_only' || !nextSpeaker) {
      this.updateTopicState(topicRow.id, { phase: 'IDLE', next_speaker: null });
      this.recordAudit(actor, 'room_resumed', null, { topic_id: topicRow.id, phase: 'IDLE' });
      this.postSystem('▶ Supervisor telah melanjutkan ruang kendali (sedang siaga).', undefined, topicRow.id);
    } else {
      const nextMax =
        topicRow.ai_turns_used >= meta.max_ai_turns ? meta.max_ai_turns + 4 : meta.max_ai_turns;
      if (nextMax !== meta.max_ai_turns) {
        this.updateRoomMeta({ max_ai_turns: nextMax });
      }
      this.updateTopicState(topicRow.id, {
        phase: 'DISCUSSING',
        next_speaker: nextSpeaker,
        turn_seq: topicRow.turn_seq + 1,
        consecutive_passes: 0,
      });
      const agents = this.getAgentRows();
      this.recordAudit(actor, 'room_resumed', null, {
        topic_id: topicRow.id,
        phase: 'DISCUSSING',
        speaker: nextSpeaker,
      });
      this.postSystem(
        `▶ Supervisor telah melanjutkan diskusi, ${agents[nextSpeaker]?.name || nextSpeaker} melanjutkan berbicara.`,
        undefined,
        topicRow.id
      );
    }
    return jsonResponse({ ok: true, room: this.buildRoomState(topicRow.id) });
  }

  private handleExtendTurns(extra: number, requestedTopicId?: string, actor: AuthRole = 'supervisor'): Response {
    const meta = this.getMetaRow();
    const topicRow = this.resolveTopicRow(requestedTopicId);
    if (meta.mode === 'dispatch_only') {
      return errorResponse('Saat ini mode penugasan murni, beralih dulu kembali ke mode “Diskusi + Penugasan”.', 400);
    }
    const enabledIds = this.getEnabledAgentIds();
    const nextMax = Math.min(30, meta.max_ai_turns + extra);
    const nextSpeaker: AgentId | null = topicRow.next_speaker || enabledIds[0] || null;
    this.updateRoomMeta({ max_ai_turns: nextMax });
    this.updateTopicState(topicRow.id, {
      phase: 'DISCUSSING',
      next_speaker: nextSpeaker,
      turn_seq: topicRow.turn_seq + 1,
      consecutive_passes: 0,
    });
    this.postSystem(
      `➕ Supervisor menambah kuota diskusi ${extra} putaran (batas disesuaikan menjadi ${nextMax} putaran), lanjutkan diskusi.`,
      undefined,
      topicRow.id
    );
    return jsonResponse({ ok: true, room: this.buildRoomState(topicRow.id) });
  }

  private async handleCreateTopic(request: Request, actor: AuthRole = 'supervisor'): Promise<Response> {
    const body = (await request.json().catch(() => ({}))) as {
      title?: string;
      topic?: string;
    };
    const rawTitle = (body.title ?? body.topic ?? '').trim();
    const existingCount = this.getTopicRows().length;
    const title = rawTitle || `Topik ${existingCount + 1}`;
    const bytes = new Uint8Array(5);
    crypto.getRandomValues(bytes);
    const topicId = `topic-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
    const now = Date.now();

    this.sql.exec(
      `INSERT INTO topics (
        id, title, phase, next_speaker, turn_seq, single_target_mode,
        ai_turns_used, exec_pings_used, consecutive_passes, created_at, updated_at
      ) VALUES (?, ?, 'IDLE', NULL, 0, 0, 0, 0, 0, ?, ?)`,
      topicId,
      title,
      now,
      now
    );

    this.updateRoomMeta({ active_topic_id: topicId });
    this.recordAudit(actor, 'topic_created', null, { topic_id: topicId, title });
    this.postSystem(`🧭 Tab topik terpisah telah dibuat: “${title}”`, undefined, topicId);

    const room = this.buildRoomState(topicId);
    this.broadcast('topic_created', { topic_id: topicId, title });
    return jsonResponse(
      {
        ok: true,
        topic_id: topicId,
        topic: room.topics.find((t) => t.id === topicId) || null,
        room,
        messages: this.getMessages(120, 0, topicId),
        tasks: this.getTasks(topicId),
      },
      201
    );
  }

  private async handleUpdateTopic(topicId: string, request: Request, actor: AuthRole = 'supervisor'): Promise<Response> {
    const existing = this.getTopicRow(topicId);
    if (!existing) return errorResponse(`Topic ${topicId} not found`, 404, 'NOT_FOUND');

    const body = (await request.json().catch(() => null)) as {
      title?: string;
      activate?: boolean;
    } | null;
    if (!body) return errorResponse('Invalid JSON');

    if (body.title !== undefined && body.title.trim()) {
      this.updateTopicState(topicId, { title: body.title.trim() });
    }
    if (body.activate) {
      this.updateRoomMeta({ active_topic_id: topicId });
    }
    return jsonResponse({ ok: true, topic_id: topicId, room: this.buildRoomState(topicId) });
  }

  private handleDeleteTopic(topicId: string): Response {
    const existing = this.getTopicRow(topicId);
    if (!existing) return errorResponse(`Topic ${topicId} not found`, 404, 'NOT_FOUND');

    const all = this.getTopicRows();
    if (all.length <= 1) {
      return errorResponse('Setidaknya satu tab topik harus dipertahankan, buka topik baru dulu lalu hapus halaman ini.', 400, 'LAST_TOPIC');
    }

    this.sql.exec(`DELETE FROM messages WHERE topic_id = ?`, topicId);
    this.sql.exec(`DELETE FROM tasks WHERE topic_id = ?`, topicId);
    this.sql.exec(`DELETE FROM topics WHERE id = ?`, topicId);

    const remaining = this.getTopicRows();
    const meta = this.getMetaRow();
    const nextActiveId =
      meta.active_topic_id === topicId ? remaining[remaining.length - 1].id : meta.active_topic_id;

    if (nextActiveId !== meta.active_topic_id) {
      this.updateRoomMeta({ active_topic_id: nextActiveId });
    } else {
      this.broadcast('room_state', this.buildRoomState());
    }

    this.recordAudit('supervisor', 'topic_deleted', null, {
      topic_id: topicId,
      title: existing.title,
    });
    this.broadcast('topic_deleted', { id: topicId, active_topic_id: nextActiveId });
    return jsonResponse({
      ok: true,
      deleted_topic_id: topicId,
      active_topic_id: nextActiveId,
      room: this.buildRoomState(nextActiveId),
    });
  }

  private async handleUpdateSettings(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      title?: string;
      topic?: string;
      supervisor_name?: string;
      supervisor_title?: string;
      mode?: RoomMode;
      ui_theme?: UiTheme;
      max_ai_turns?: number;
      max_exec_pings?: number;
      max_daily_dispatches?: number;
      lease_minutes?: number;
      muse_a_name?: string;
      muse_a_role?: string;
      muse_b_name?: string;
      muse_b_role?: string;
    } | null;

    if (!body) return errorResponse('Invalid JSON');

    const agents = this.getAgentRows();
    if ((body.muse_a_name !== undefined || body.muse_a_role !== undefined) && agents.muse_a) {
      const nextAName = body.muse_a_name?.trim().slice(0, 32) || agents.muse_a.name;
      this.sql.exec(
        `UPDATE agents SET name = ?, role = ? WHERE id = 'muse_a'`,
        nextAName,
        body.muse_a_role?.trim() ?? agents.muse_a.role
      );
      if (nextAName !== agents.muse_a.name) {
        this.sql.exec(`UPDATE messages SET sender_name = ? WHERE sender = 'muse_a'`, nextAName);
      }
    }
    if ((body.muse_b_name !== undefined || body.muse_b_role !== undefined) && agents.muse_b) {
      const nextBName = body.muse_b_name?.trim().slice(0, 32) || agents.muse_b.name;
      this.sql.exec(
        `UPDATE agents SET name = ?, role = ? WHERE id = 'muse_b'`,
        nextBName,
        body.muse_b_role?.trim() ?? agents.muse_b.role
      );
      if (nextBName !== agents.muse_b.name) {
        this.sql.exec(`UPDATE messages SET sender_name = ? WHERE sender = 'muse_b'`, nextBName);
      }
    }

    const meta = this.getMetaRow();
    const activeTopic = this.resolveTopicRow(meta.active_topic_id);
    const nextMode: RoomMode =
      body.mode && VALID_ROOM_MODES.includes(body.mode) ? body.mode : meta.mode;
    const nextTheme: UiTheme =
      body.ui_theme && VALID_UI_THEMES.includes(body.ui_theme)
        ? body.ui_theme
        : meta.ui_theme || 'paper';

    const nextSupervisorName =
      body.supervisor_name !== undefined
        ? body.supervisor_name.trim().slice(0, 32) || 'Supervisor'
        : meta.supervisor_name;

    if (nextSupervisorName !== meta.supervisor_name) {
      this.sql.exec(
        `UPDATE messages SET sender_name = ? WHERE sender = 'supervisor'`,
        nextSupervisorName
      );
    }

    const modeSwitchedToDispatchOnly =
      nextMode === 'dispatch_only' &&
      meta.mode !== 'dispatch_only' &&
      activeTopic.phase === 'DISCUSSING';

    this.updateRoomMeta({
      title: body.title?.trim().slice(0, 48) || meta.title,
      supervisor_name: nextSupervisorName,
      supervisor_title:
        body.supervisor_title !== undefined
          ? body.supervisor_title.trim().slice(0, 20) || 'Supervisor'
          : meta.supervisor_title,
      mode: nextMode,
      ui_theme: nextTheme,
      max_ai_turns:
        body.max_ai_turns !== undefined
          ? clampInt(body.max_ai_turns, 2, 30, meta.max_ai_turns)
          : meta.max_ai_turns,
      max_exec_pings:
        body.max_exec_pings !== undefined
          ? clampInt(body.max_exec_pings, 0, 20, meta.max_exec_pings)
          : meta.max_exec_pings,
      max_daily_dispatches:
        body.max_daily_dispatches !== undefined
          ? clampInt(body.max_daily_dispatches, 1, 200, meta.max_daily_dispatches)
          : meta.max_daily_dispatches,
      lease_minutes:
        body.lease_minutes !== undefined
          ? clampInt(body.lease_minutes, 5, 1440, meta.lease_minutes)
          : meta.lease_minutes,
    });

    if (body.topic !== undefined && body.topic.trim()) {
      this.updateTopicState(activeTopic.id, { title: body.topic.trim() });
    }
    if (modeSwitchedToDispatchOnly) {
      this.updateTopicState(activeTopic.id, { phase: 'IDLE', next_speaker: null });
    }

    if (body.mode && nextMode !== meta.mode) {
      this.recordAudit('supervisor', 'room_mode_changed', null, { from: meta.mode, to: nextMode });
      this.postSystem(MODE_SWITCH_NOTICE[nextMode], undefined, activeTopic.id);
    }

    return jsonResponse({ ok: true, room: this.buildRoomState() });
  }

  private handleGetSecurityStatus(): Response {
    const now = Date.now();
    const agentList = this.getAgentRowList();
    const defaultRoom = (this.env.DEFAULT_ROOM_ID || 'main').trim() || 'main';
    const allowedRooms = (this.env.ALLOWED_ROOMS || defaultRoom)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const status: SecurityStatus = {
      supervisor_token_configured: isUsableSecret(this.env.SUPERVISOR_TOKEN),
      cf_access_enabled: Boolean(
        this.env.CF_ACCESS_TEAM_DOMAIN?.trim() &&
          this.env.CF_ACCESS_AUD?.trim() &&
          this.env.CF_ACCESS_ALLOWED_EMAIL?.trim()
      ),
      allowed_rooms: allowedRooms,
      env_fallbacks: {
        muse_a: { configured: isUsableSecret(this.env.MUSE_A_TOKEN) },
        muse_b: { configured: isUsableSecret(this.env.MUSE_B_TOKEN) },
      },
      members: agentList.map((row) => {
        const p = this.formatAgentPresence(row, now);
        return {
          id: p.id,
          name: p.name,
          role: p.role,
          color: p.color,
          enabled: p.enabled,
          kind: p.kind,
          trusted: p.trusted,
          appointed_supervisor: p.appointed_supervisor,
          is_human: p.is_human,
          permission_level: p.permission_level,
          token_source: p.token_source,
          token_updated_at: p.token_updated_at,
          last_seen_at: p.last_seen_at,
          state: p.state,
        };
      }),
    };

    return jsonResponse({ ok: true, security: status });
  }

  private async isTokenAlreadyInUse(plainToken: string): Promise<boolean> {
    const candidate = plainToken.trim();
    if (
      isUsableSecret(this.env.SUPERVISOR_TOKEN) &&
      timingSafeEquals(candidate, this.env.SUPERVISOR_TOKEN.trim())
    ) {
      return true;
    }
    for (const id of ['muse_a', 'muse_b'] as AgentId[]) {
      const envToken = this.getEnvFallbackToken(id);
      if (envToken && timingSafeEquals(candidate, envToken)) return true;
    }
    const candidateHash = await sha256Hex(candidate);
    for (const ag of this.getAgentRowList()) {
      if (ag.token_hash && timingSafeEquals(candidateHash, ag.token_hash)) return true;
    }
    return false;
  }

  private async handleCreateMember(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      id?: string;
      name?: string;
      role?: string;
      color?: AgentColor;
      custom_token?: string;
      kind?: string;
      enabled?: boolean;
      is_human?: boolean;
    } | null;

    if (!body || !body.name?.trim()) {
      return errorResponse('Masukkan nama peserta');
    }

    const existingList = this.getAgentRowList();
    let id: string | null = null;
    if (body.id?.trim()) {
      id = sanitizeAgentId(body.id);
      if (!id) {
        return errorResponse(
          'ID peserta harus 2–32 karakter huruf Inggris kecil, angka, garis bawah, atau tanda hubung, dan tidak boleh memakai kata cadangan sistem',
          400,
          'INVALID_MEMBER_ID'
        );
      }
    } else {
      let idx = existingList.length + 1;
      while (true) {
        const candidate = `agent_${idx}`;
        if (!existingList.some((a) => a.id === candidate)) {
          id = candidate;
          break;
        }
        idx += 1;
      }
    }

    if (existingList.some((a) => a.id === id)) {
      return errorResponse(`ID peserta “${id}” sudah ada`, 409, 'MEMBER_EXISTS');
    }

    let plainToken = '';
    if (body.custom_token && body.custom_token.trim()) {
      if (!isUsableSecret(body.custom_token)) {
        return errorResponse('Token kustom minimal 16 karakter dan tidak boleh memakai string templat', 400, 'WEAK_TOKEN');
      }
      plainToken = body.custom_token.trim();
      if (await this.isTokenAlreadyInUse(plainToken)) {
        return errorResponse(
          'Token ini sudah dipakai admin atau peserta lain, ganti dengan yang lain',
          409,
          'TOKEN_IN_USE'
        );
      }
    } else {
      plainToken = generateHighEntropyToken(id.slice(0, 8));
    }

    const tokenHash = await sha256Hex(plainToken);
    const color = normalizeAgentColor(body.color, existingList.length);
    const maxSort = existingList.reduce((acc, a) => Math.max(acc, a.sort_order), 0);
    const now = Date.now();

    // New registry members start disabled (enabled=false) so an external
    // adapter can be wired and verified before it can speak or be woken;
    // the supervisor enables it explicitly from the members page. An
    // explicit enabled:true in the request is the only override. Trust
    // always starts at discuss-only (trusted=0): promotion is a separate
    // explicit supervisor action, never a creation-time field.
    const kind = body.kind === 'builtin' ? 'builtin' : 'external';
    const startEnabled = body.enabled === true ? 1 : 0;
    // Builtin members are AI by definition; only external entries can
    // be marked human (QR phone login eligibility).
    const isHuman = kind !== 'builtin' && body.is_human === true ? 1 : 0;
    this.sql.exec(
      `INSERT INTO agents (
        id, name, role, color, enabled, state, last_seen_at, cursor_msg_id, handled_turn_seq,
                token_hash, token_updated_at, sort_order, kind, trusted, is_human
      ) VALUES (?, ?, ?, ?, ?, 'offline', NULL, 0, 0, ?, ?, ?, ?, 0, ?)`,
      id,
      body.name.trim().slice(0, 32),
      (body.role || 'Kolaborator').trim().slice(0, 64),
      color,
      startEnabled,
      tokenHash,
      now,
      maxSort + 1,
      kind,
      isHuman
    );

    this.recordAudit('supervisor', 'member_created', null, {
      member_id: id,
      name: body.name.trim(),
      kind,
      enabled: startEnabled === 1,
      is_human: isHuman === 1,
      color,
    });

    const room = this.buildRoomState();
    this.broadcast('room_state', room);

    return jsonResponse(
      {
        ok: true,
        member: room.agents[id],
        one_time_token: plainToken,
        room,
      },
      201
    );
  }

  private async handleUpdateMember(memberId: string, request: Request, actor: AuthRole): Promise<Response> {
    const existing = this.getAgentRows()[memberId];
    if (!existing) return errorResponse(`Member ${memberId} not found`, 404, 'NOT_FOUND');

    const body = (await request.json().catch(() => null)) as {
      name?: string;
      role?: string;
      color?: AgentColor;
      enabled?: boolean;
      trusted?: boolean;
      supervisor_appointed?: boolean;
      is_human?: boolean;
    } | null;
    if (!body) return errorResponse('Invalid JSON');

    // T-012 a: member administration (trust/level/enable/appoint) is
    // root-only. Appointed supervisors may only create/confirm tasks
    // and assign assignee/reviewer; they cannot modify any member,
    // including themselves, and can never touch the root supervisor,
    // who is not a member entry at all.
    const actorIsRoot = this.isRootSupervisor(actor);
    if (!actorIsRoot) {
      return errorResponse(
        'Only the root supervisor can modify members (trust, level, enable, supervisor appointment)',
        403,
        'ROOT_SUPERVISOR_ONLY'
      );
    }
    const wantsAppointChange =
      typeof body.supervisor_appointed === 'boolean' &&
      (body.supervisor_appointed ? 1 : 0) !== (existing.supervisor_appointed ?? 0);
    if (wantsAppointChange && !actorIsRoot) {
      return errorResponse(
        'Only the root supervisor can appoint or revoke supervisors',
        403,
        'ROOT_SUPERVISOR_ONLY'
      );
    }
    const nextName =
      body.name !== undefined ? body.name.trim().slice(0, 32) || existing.name : existing.name;
    const nextRole =
      body.role !== undefined ? body.role.trim().slice(0, 64) : existing.role;
    const nextColor =
      body.color !== undefined ? normalizeAgentColor(body.color, existing.sort_order) : existing.color;
    const nextEnabled =
      typeof body.enabled === 'boolean' ? (body.enabled ? 1 : 0) : existing.enabled;
    // Trust promotion/demotion. This handler is supervisor-only (route
    // gate), so external members can never promote themselves. Builtin
    // members are implicitly trusted; the column is only meaningful for
    // external members.
    const nextTrusted =
      typeof body.trusted === 'boolean' ? (body.trusted ? 1 : 0) : existing.trusted ?? 0;
    const trustChanged = nextTrusted !== (existing.trusted ?? 0);
    let nextAppointed =
      typeof body.supervisor_appointed === 'boolean'
        ? body.supervisor_appointed
          ? 1
          : 0
        : existing.supervisor_appointed ?? 0;
    // T-012 simplified: demoting trust directly clears BOTH execute
    // and appointed-supervisor status, back to review/discuss. There
    // is no suspended seat and no re-activation flow; the root must
    // appoint them again if they should supervise later.
    const isDemotion =
      trustChanged && nextTrusted === 0 && existing.kind !== 'builtin';
    const supervisorClearedOnDemotion =
      isDemotion && (existing.supervisor_appointed ?? 0) === 1;
    if (isDemotion) nextAppointed = 0;
    const appointChanged =
      nextAppointed !== (existing.supervisor_appointed ?? 0) &&
      !supervisorClearedOnDemotion;
    if (nextAppointed === 1 && nextEnabled !== 1) {
      return errorResponse(
        'An appointed supervisor must be an enabled member; enable them first',
        400,
        'SUPERVISOR_MUST_BE_ENABLED'
      );
    }
    const nextIsHuman =
      existing.kind === 'builtin'
        ? 0
        : typeof body.is_human === 'boolean'
          ? body.is_human
            ? 1
            : 0
          : existing.is_human ?? 0;
    const nextPermissionLevel: PermissionLevel =
      nextAppointed === 1 && nextEnabled === 1
        ? 'supervisor'
        : existing.kind === 'builtin' || nextTrusted === 1
          ? 'execute'
          : 'review';

    this.sql.exec(
      `UPDATE agents SET name = ?, role = ?, color = ?, enabled = ?, trusted = ?, supervisor_appointed = ?, is_human = ? WHERE id = ?`,
      nextName,
      nextRole,
      nextColor,
      nextEnabled,
      nextTrusted,
      nextAppointed,
      nextIsHuman,
      memberId
    );

    if (nextName !== existing.name) {
      this.sql.exec(`UPDATE messages SET sender_name = ? WHERE sender = ?`, nextName, memberId);
    }

    if (nextEnabled === 0) {
      this.sql.exec(`DELETE FROM ws_tickets WHERE role = ?`, memberId);
      this.revokeDeviceSessionsForRole(memberId, 'Member disabled');
      this.closeMemberSockets(memberId, 'Member disabled');
    }

    this.recordAudit(actor, 'member_updated', null, {
      member_id: memberId,
      name: nextName,
      enabled: nextEnabled === 1,
      trusted: nextTrusted === 1,
      appointed_supervisor: nextAppointed === 1,
      is_human: nextIsHuman === 1,
      permission_level: nextPermissionLevel,
    });
    if (appointChanged) {
      this.recordAudit(
        actor,
        nextAppointed === 1 ? 'member_appointed_supervisor' : 'member_revoked_supervisor',
        null,
        {
          member_id: memberId,
          name: nextName,
          appointed_by: actor,
          returned_permission_level: nextPermissionLevel,
        }
      );
      this.postSystem(
        nextAppointed === 1
          ? `👑 Supervisor asli telah menunjuk “${nextName}” sebagai supervisor: hanya bisa menambah tugas, mengonfirmasi tugas, menunjuk pelaksana dan peninjau;` +
              `naik/turun tingkat/kepercayaan dan hak admin lain harus disetujui supervisor asli, dan tidak bisa mengubah supervisor asli.`
          : `👑 Supervisor asli telah mencabut identitas supervisor “${nextName}”, kembali ke tingkat kepercayaan sebelumnya (${nextPermissionLevel === 'execute' ? 'pelaksanaan' : 'peninjauan dan diskusi'}).`
      );
    }
    // Demotion of a trusted external member triggers task disposition
    // (T-010): unassign execution/review cards and notify the supervisor.
    // Builtin members are implicitly trusted, so toggling their column
    // never demotes them and never touches their cards.
    const demotedTasks = isDemotion
      ? await this.handleMemberDemotion(memberId, nextName, actor)
      : null;

    // T-012 simplified: the appointed seat was cleared above with the
    // trust demotion; announce it publicly with audit.
    const supervisorWarning = supervisorClearedOnDemotion
      ? `“${nextName}” telah diturunkan menjadi anggota biasa, identitas pelaksanaan dan supervisor yang ditunjuk telah langsung dihapus, kembali ke lapisan peninjauan dan diskusi;` +
        `setelah itu harus ditunjuk ulang oleh supervisor asli, baru menjadi supervisor lagi.`
      : null;
    if (supervisorClearedOnDemotion) {
      this.recordAudit(actor, 'member_supervisor_cleared_on_demotion', null, {
        member_id: memberId,
        name: nextName,
        reason: 'trust_demoted',
        warning: supervisorWarning,
        returned_permission_level: nextPermissionLevel,
      });
      this.postSystem(`👑 Identitas supervisor telah dihapus: ${supervisorWarning}`);
    }
    if (trustChanged) {
      this.recordAudit(
        actor,
        nextTrusted === 1 ? 'member_promoted_trusted' : 'member_demoted_discuss_only',
        null,
        {
          member_id: memberId,
          kind: existing.kind,
          ...(demotedTasks
            ? { affected_task_ids: demotedTasks.map((t) => t.id) }
            : {}),
        }
      );
    }

    const room = this.buildRoomState();
    this.broadcast('room_state', room);
    return jsonResponse({
      ok: true,
      member: room.agents[memberId],
      room,
      ...(demotedTasks
        ? {
            demotion: {
              affected_tasks: demotedTasks,
              disposition_options: ['reassign', 'freeze', 'complete', 'delete'],
              supervisor_warning: supervisorWarning,
              supervisor_cleared: supervisorClearedOnDemotion,
            },
          }
        : {}),
    });
  }

  private async handleRotateMemberToken(memberId: string, request: Request): Promise<Response> {
    const existing = this.getAgentRows()[memberId];
    if (!existing) return errorResponse(`Member ${memberId} not found`, 404, 'NOT_FOUND');

    const body = (await request.json().catch(() => ({}))) as {
      mode?: 'generate' | 'custom' | 'reset_env';
      custom_token?: string;
    };

    const mode = body.mode || (body.custom_token ? 'custom' : 'generate');
    const now = Date.now();

    if (mode === 'reset_env') {
      if (!this.getEnvFallbackToken(memberId)) {
        return errorResponse(
          'Peserta ini tidak punya cadangan Cloudflare Secret yang sesuai, tidak dapat diatur ulang menjadi kunci lingkungan',
          400,
          'NO_ENV_FALLBACK'
        );
      }
      this.sql.exec(
        `UPDATE agents SET token_hash = NULL, token_fingerprint = NULL, token_updated_at = ? WHERE id = ?`,
        now,
        memberId
      );
      this.sql.exec(`DELETE FROM ws_tickets WHERE role = ?`, memberId);
      this.revokeDeviceSessionsForRole(memberId, 'Token reset');
      this.closeMemberSockets(memberId, 'Token reset');
      this.recordAudit('supervisor', 'member_token_reset_to_env', null, { member_id: memberId });
      const room = this.buildRoomState();
      this.broadcast('room_state', room);
      return jsonResponse({
        ok: true,
        mode: 'reset_env',
        room,
      });
    }

    let plainToken = '';
    if (mode === 'custom') {
      if (!isUsableSecret(body.custom_token)) {
        return errorResponse('Token baru minimal 16 karakter dan tidak boleh memakai string templat', 400, 'WEAK_TOKEN');
      }
      plainToken = body.custom_token.trim();
      if (await this.isTokenAlreadyInUse(plainToken)) {
        return errorResponse(
          'Token ini sudah dipakai admin atau peserta lain, ganti dengan yang lain',
          409,
          'TOKEN_IN_USE'
        );
      }
    } else {
      plainToken = generateHighEntropyToken(memberId.slice(0, 8));
    }

    const tokenHash = await sha256Hex(plainToken);

    this.sql.exec(
      `UPDATE agents SET token_hash = ?, token_fingerprint = NULL, token_updated_at = ? WHERE id = ?`,
      tokenHash,
      now,
      memberId
    );
    this.sql.exec(`DELETE FROM ws_tickets WHERE role = ?`, memberId);
    this.revokeDeviceSessionsForRole(memberId, 'Token rotated');
    this.closeMemberSockets(memberId, 'Token rotated');

    this.recordAudit('supervisor', 'member_token_rotated', null, {
      member_id: memberId,
      mode,
    });

    const room = this.buildRoomState();
    this.broadcast('room_state', room);

    return jsonResponse({
      ok: true,
      mode,
      one_time_token: plainToken,
      room,
    });
  }

  private handleDeleteMember(memberId: string): Response {
    const existing = this.getAgentRows()[memberId];
    if (!existing) return errorResponse(`Member ${memberId} not found`, 404, 'NOT_FOUND');

    const remaining = this.getAgentRowList().filter((a) => a.id !== memberId);
    if (remaining.length === 0) {
      return errorResponse('Setidaknya satu peserta harus dipertahankan', 400, 'LAST_MEMBER');
    }

    this.sql.exec(`DELETE FROM agents WHERE id = ?`, memberId);
    this.sql.exec(`DELETE FROM ws_tickets WHERE role = ?`, memberId);
    this.revokeDeviceSessionsForRole(memberId, 'Member removed');
    this.closeMemberSockets(memberId, 'Member removed');
    delete this.liveSeenAt[memberId];
    delete this.lastPersistedSeenAt[memberId];

    this.recordAudit('supervisor', 'member_deleted', null, {
      member_id: memberId,
      name: existing.name,
    });
    const room = this.buildRoomState();
    this.broadcast('room_state', room);
    return jsonResponse({ ok: true, deleted_member_id: memberId, room });
  }

  private handlePoll(url: URL, agent: AgentId): Response {
    const since = Math.max(0, Number(url.searchParams.get('since') || '0') || 0);
    const stateParam = url.searchParams.get('state') as AgentActivityState | null;
    const requestedTopic = url.searchParams.get('topic');

    this.touchAgentPresence(agent, {
      state:
        stateParam && ['idle', 'thinking', 'working'].includes(stateParam)
          ? stateParam
          : undefined,
      cursorMsgId: since,
    });

    // Bare poll (since=0) must not replay history: fall back to the agent's
    // stored cursor so already-answered supervisor messages stay read.
    // (2026-12-21: since=0 returned the latest 50, so a stale EXECUTING
    // topic reported should_wake forever and masked newer topics.)
    const agentRow = this.getAgentRows()[agent];
    const effectiveSince = since > 0 ? since : agentRow?.cursor_msg_id ?? 0;

    const primaryTopic = this.resolveTopicRow(requestedTopic);
    // Evaluate every topic (unless pinned) and pick the pending wake with
    // the newest triggering message, instead of the first quiet-primary
    // fallback that a stale topic could hijack.
    const candidates = requestedTopic ? [primaryTopic] : this.getTopicRows();
    let chosenTopic = primaryTopic;
    let unread = this.getMessages(50, effectiveSince, primaryTopic.id);
    let tasks = this.getTasks(primaryTopic.id);
    let decision = this.evaluateWakeForTopic(agent, primaryTopic, unread, tasks);
    const pendingTopics: Array<{ topic_id: string; wake_reason: string | null; wake_key: string | null }> = [];

    for (const candidate of candidates) {
      const candTasks = candidate.id === primaryTopic.id ? tasks : this.getTasks(candidate.id);
      const candUnread =
        candidate.id === primaryTopic.id ? unread : this.getMessages(50, effectiveSince, candidate.id);
      const candDecision =
        candidate.id === primaryTopic.id
          ? decision
          : this.evaluateWakeForTopic(agent, candidate, candUnread, candTasks);
      if (!candDecision.should_wake) continue;
      pendingTopics.push({
        topic_id: candidate.id,
        wake_reason: candDecision.wake_reason,
        wake_key: candDecision.wake_key,
      });
      const better =
        !decision.should_wake ||
        candDecision.wake_msg_id > decision.wake_msg_id ||
        (candDecision.wake_msg_id === decision.wake_msg_id &&
          candidate.id === primaryTopic.id &&
          chosenTopic.id !== primaryTopic.id);
      if (better) {
        chosenTopic = candidate;
        unread = candUnread;
        tasks = candTasks;
        decision = candDecision;
      }
    }

    // Explicit supervisor wake-button requests are first-class wake events:
    // they fire regardless of phase / next_speaker / @mentions. A request
    // already acked as read is being handled, so it does not re-wake; a
    // hook_awake with no read for 90s re-wakes (hook fired, agent died).
    const pendingWakes = this.getPendingWakesForAgent(agent);
    const nowMs = Date.now();
    const eligibleWakes = pendingWakes.filter(
      (w) =>
        (!requestedTopic || w.topic_id === requestedTopic) &&
        (w.status === 'pending' ||
          (w.status === 'hook_awake' &&
            w.hook_awake_at !== null &&
            nowMs - w.hook_awake_at >= WAKE_REWAKE_HOOK_MS))
    );
    if (eligibleWakes.length > 0) {
      const wake = eligibleWakes[eligibleWakes.length - 1];
      const wakeTopic = this.getTopicRow(wake.topic_id);
      if (wakeTopic) {
        chosenTopic = wakeTopic;
        unread = this.getMessages(50, effectiveSince, wakeTopic.id);
        tasks = this.getTasks(wakeTopic.id);
        decision = {
          should_wake: true,
          wake_reason: 'supervisor_wake_request',
          wake_key: `wake:${wake.id}`,
          suggested_poll_ms: 2_000,
          wake_msg_id: 0,
        };
        if (!pendingTopics.some((t) => t.topic_id === wakeTopic.id)) {
          pendingTopics.push({
            topic_id: wakeTopic.id,
            wake_reason: 'supervisor_wake_request',
            wake_key: `wake:${wake.id}`,
          });
        }
      }
    }

    // Ordinary members see only active supervisor-assigned review duty;
    // execution cards never appear for them.
    const myTasks = this.canTakeTasks(agent)
      ? tasks.filter((t) => t.assignee === agent || t.reviewer === agent)
      : tasks.filter(
          (t) => t.reviewer === agent && t.status === 'review' && t.confirmed_by_supervisor
        );
    const meta = this.getMetaRow();

    const resp: PollResponse = {
      ok: true,
      agent,
      topic_id: chosenTopic.id,
      server_time: Date.now(),
      room: this.buildRoomState(chosenTopic.id),
      mode_guidance: MODE_GUIDANCE[meta.mode || 'discuss_and_dispatch'],
      should_wake: decision.should_wake,
      wake_reason: decision.wake_reason,
      wake_key: decision.wake_key,
      suggested_poll_ms: decision.suggested_poll_ms,
      unread_messages: meta.mode === 'dispatch_only' ? [] : unread,
      pending_topics: pendingTopics,
      pending_wakes: pendingWakes,
      my_tasks: myTasks,
    };

    if (decision.should_wake) {
      if (meta.mode !== 'dispatch_only') {
        resp.recent_context = this.getMessages(25, 0, chosenTopic.id);
      }
      resp.all_tasks = tasks;
    }

    return jsonResponse(resp);
  }

  private async handleAgentState(request: Request, agent: AgentId): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      state?: AgentActivityState;
      cursor_msg_id?: number;
    } | null;

    if (!body) return errorResponse('Invalid JSON');
    const valid: AgentActivityState[] = ['idle', 'thinking', 'working', 'offline'];
    const nextState = body.state && valid.includes(body.state) ? body.state : 'idle';

    this.touchAgentPresence(agent, {
      state: nextState,
      cursorMsgId: typeof body.cursor_msg_id === 'number' ? body.cursor_msg_id : undefined,
      forcePersist: true,
    });

    return jsonResponse({ ok: true, room: this.buildRoomState() });
  }


  private handleExportConversation(url: URL): Response {
    const format = url.searchParams.get('format') === 'txt' ? 'txt' : 'md';
    const topicParam = url.searchParams.get('topic') || undefined;
    const meta = this.getMetaRow();
    const topics = this.buildTopicSummaries().filter(
      (t) => !topicParam || t.id === topicParam
    );
    if (topicParam && topics.length === 0) {
      return errorResponse(`Topic ${topicParam} not found`, 404, 'NOT_FOUND');
    }
    const messages = topicParam
      ? this.getMessages(10000, 0, topicParam)
      : this.getAllMessages(10000);
    const tasks = this.getTasks('all').filter(
      (t) => !topicParam || t.topic_id === topicParam
    );
    const fmtTime = (ms: number) =>
      new Intl.DateTimeFormat('id-ID', {
        timeZone: 'Asia/Jakarta',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
      }).format(new Date(ms));
    const lines: string[] = [];
    if (format === 'md') {
      lines.push(`# ${meta.title} — Ekspor percakapan`, '');
      lines.push(`- Waktu ekspor: ${fmtTime(Date.now())} (Asia/Jakarta)`);
      lines.push(`- Cakupan: ${topicParam ? topics[0].title : 'semua topik'} (${messages.length} pesan)`, '');
    } else {
      lines.push(`${meta.title} — Ekspor percakapan`);
      lines.push(`Waktu ekspor: ${fmtTime(Date.now())} (Asia/Jakarta)`);
      lines.push(`Cakupan: ${topicParam ? topics[0].title : 'semua topik'} (${messages.length} pesan)`, '');
    }
    for (const topic of topics) {
      lines.push(format === 'md' ? `## Topik: ${topic.title}` : `=== Topik: ${topic.title} ===`, '');
      const topicMsgs = messages.filter((m) => m.topic_id === topic.id);
      if (topicMsgs.length === 0) lines.push('(tidak ada pesan)', '');
      for (const m of topicMsgs) {
        const reply = m.meta?.reply_to_id ? `（Balas #${m.meta.reply_to_id}）` : '';
        if (format === 'md') {
          lines.push(`**[${fmtTime(m.created_at)}] ${m.sender_name}**${reply}：`, '', m.content, '');
        } else {
          lines.push(`[${fmtTime(m.created_at)}] ${m.sender_name}${reply}：${m.content}`, '');
        }
      }
      const topicTasks = tasks.filter((t) => t.topic_id === topic.id);
      if (topicTasks.length > 0) {
        lines.push(format === 'md' ? '### Kartu tugas' : '--- Kartu tugas ---', '');
        for (const t of topicTasks) {
          lines.push(
            format === 'md'
              ? `- **${t.id}** ${t.title} (${t.status}, penanggung jawab: ${t.assignee}${t.reviewer ? `，Peninjau: ${t.reviewer}` : ''}）`
              : `- ${t.id} ${t.title} (${t.status}, penanggung jawab: ${t.assignee}${t.reviewer ? `，Peninjau: ${t.reviewer}` : ''}）`
          );
          if (t.description) lines.push(`  - Keterangan: ${t.description}`);
          if (t.deliverable) lines.push(`  - Serahan: ${t.deliverable}`);
          if (t.forbidden) lines.push(`  - Larangan: ${t.forbidden}`);
        }
        lines.push('');
      }
    }
    const body = lines.join('\n');
    const date = new Date().toISOString().slice(0, 10);
    return new Response(body, {
      headers: {
        'content-type': format === 'md' ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8',
        'content-disposition': `attachment; filename="war-room-conversation-${date}.${format}"`,
        'cache-control': 'no-store',
      },
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    const roomIdHeader = request.headers.get('X-WarRoom-Room-Id');
    if (roomIdHeader) {
      const meta = this.getMetaRow();
      if (meta.room_id !== roomIdHeader) {
        this.sql.exec(`UPDATE room_meta SET room_id = ? WHERE id = 1`, roomIdHeader);
      }
    }

    // QR exchange is the one unauthenticated write: the one-time code
    // in the body is the credential (single-use, 2 min, rate-limited).
    if (path === '/api/qr-login/exchange' && method === 'POST') {
      return this.handleExchangeQrLoginCode(request);
    }

    // Auth verification endpoint (supports Supervisor OR any enabled participant token!)
    if (path === '/api/auth/check' && method === 'GET') {
      const hasExplicitToken = Boolean(request.headers.get('X-WarRoom-Internal-Token'));
      const auth = await this.authenticate(request);
      const role = auth?.role || null;
      if (!role) {
        return jsonResponse(
          {
            ok: false,
            authenticated: false,
            error: hasExplicitToken ? 'Token tidak valid atau telah dinonaktifkan, periksa lagi' : undefined,
          },
          hasExplicitToken ? 401 : 200
        );
      }
      return jsonResponse({
        ok: true,
        authenticated: true,
        role,
        me: this.buildViewerIdentity(role),
        auth_via: auth?.via || null,
        device_id: auth?.deviceId || null,
        device_expires_at: auth?.deviceExpiresAt || null,
        qr_login_eligible: this.canUseQrLogin(role),
      });
    }

    if (path === '/api/ws') {
      const ticket = url.searchParams.get('ticket');
      const auth = await this.authenticate(request);
      let role = auth?.role || null;
      let deviceId = auth?.deviceId || null;
      if (!role && ticket) {
        const consumed = this.consumeWsTicket(ticket);
        role = consumed?.role || null;
        deviceId = consumed?.deviceId || null;
      }
      if (!role) return errorResponse('Invalid or expired WebSocket ticket', 401, 'UNAUTHORIZED');
      return this.handleWebSocketUpgrade(request, role, url.searchParams.get('topic') || undefined, deviceId);
    }

    const auth = await this.authenticate(request);
    const role = auth?.role || null;
    if (!auth || !role) {
      return errorResponse('Unauthorized: invalid or missing token', 401, 'UNAUTHORIZED');
    }

    if (path === '/api/ws-ticket' && method === 'POST') return this.handleCreateWsTicket(auth);

    // QR phone login + device sessions
    if (path === '/api/qr-login/code' && method === 'POST') {
      return this.handleCreateQrLoginCode(auth);
    }
    if (path === '/api/devices' && method === 'GET') {
      return this.handleListDevices(auth);
    }
    const deviceMatch = path.match(/^\/api\/devices\/([A-Za-z0-9_-]+)$/);
    if (deviceMatch && method === 'DELETE') {
      return this.handleRevokeDevice(auth, deviceMatch[1]);
    }

    // Web Push (phase 3): subscriptions bind to identity + device session
    if (path === '/api/push/vapid-public-key' && method === 'GET') {
      return this.handlePushPublicKey(auth);
    }
    if (path === '/api/push/subscribe' && method === 'POST') {
      return this.handlePushSubscribe(request, auth);
    }
    if (path === '/api/push/subscribe' && method === 'DELETE') {
      return this.handlePushUnsubscribe(request, auth);
    }
    if (path === '/api/push/status' && method === 'GET') {
      return this.handlePushStatus(url, auth);
    }
    if (path === '/api/push/test' && method === 'POST') {
      return this.handlePushTest(request, auth);
    }
    if (path === '/api/push/deliveries' && method === 'GET') {
      return this.handlePushDeliveries(url, auth);
    }

    if (path === '/api/snapshot' && method === 'GET') {
      const limit = clampInt(url.searchParams.get('limit'), 10, 300, 120);
      const topicParam = url.searchParams.get('topic') || undefined;
      const snap = this.getSnapshot(role, limit, topicParam);
      return jsonResponse({ ok: true, role, ...snap });
    }

    if (path === '/api/poll' && method === 'GET') {
      if (role === 'supervisor') {
        return errorResponse(
          'Poll endpoint is for room participants; use /api/snapshot or /api/ws for supervisor',
          400
        );
      }
      return this.handlePoll(url, role);
    }

    if (path === '/api/wake' && method === 'POST') {
      // T-012 a: wake button is root-only; appointed supervisors only
      // create/confirm tasks and assign seats.
      if (!this.isRootSupervisor(role)) {
        return errorResponse('Only the root supervisor can wake members', 403, 'ROOT_SUPERVISOR_ONLY');
      }
      return this.handleCreateWake(request, role);
    }
    const wakeAckMatch = path.match(/^\/api\/wake\/(\d+)\/ack$/);
    if (wakeAckMatch && method === 'POST') {
      if (role === 'supervisor') {
        return errorResponse('Only the woken participant can ack', 403, 'FORBIDDEN');
      }
      return this.handleWakeAck(Number(wakeAckMatch[1]), request, role);
    }

    if (path === '/api/agent/state' && method === 'POST') {
      if (role === 'supervisor') {
        return errorResponse('Only participants can report agent state', 403, 'FORBIDDEN');
      }
      return this.handleAgentState(request, role);
    }

    if (path === '/api/messages' && method === 'GET') {
      const meta = this.getMetaRow();
      if (!this.isSupervisor(role) && meta.mode === 'dispatch_only') {
        return jsonResponse({ ok: true, messages: [] });
      }
      const since = Math.max(0, Number(url.searchParams.get('since') || '0') || 0);
      const limit = clampInt(url.searchParams.get('limit'), 1, 200, 50);
      const topicId = url.searchParams.get('topic') || undefined;
      return jsonResponse({ ok: true, messages: this.getMessages(limit, since, topicId) });
    }

    if (path === '/api/messages' && method === 'POST') return this.handlePostMessage(request, role);

    const msgMatch = path.match(/^\/api\/messages\/(\d+)$/);
    if (msgMatch && method === 'DELETE') {
      return this.handleDeleteMessage(Number(msgMatch[1]), role);
    }

    if (path === '/api/tasks' && method === 'GET') {
      const topicParam = url.searchParams.get('topic') || undefined;
      return jsonResponse({ ok: true, tasks: this.getTasks(topicParam) });
    }
    if (path === '/api/tasks' && method === 'POST') return this.handleCreateTask(request, role);

    const taskMatch = path.match(/^\/api\/tasks\/([A-Za-z0-9_-]+)$/);
    if (taskMatch) {
      const taskId = taskMatch[1];
      if (method === 'PATCH') return this.handleUpdateTask(request, taskId, role);
      if (method === 'DELETE') return this.handleDeleteTask(request, taskId, role);
    }

    // Topic management routes
    if (path === '/api/topics' && method === 'GET') {
      return jsonResponse({
        ok: true,
        active_topic_id: this.getMetaRow().active_topic_id,
        topics: this.buildTopicSummaries(),
      });
    }
    if (path === '/api/topics' && method === 'POST') {
      if (!this.isRootSupervisor(role)) {
        return errorResponse('Only the root supervisor can create topics', 403, 'ROOT_SUPERVISOR_ONLY');
      }
      return this.handleCreateTopic(request, role);
    }
    const topicMatch = path.match(/^\/api\/topics\/([A-Za-z0-9_-]+)$/);
    if (topicMatch) {
      const topicId = topicMatch[1];
      if (method === 'PATCH') {
        if (!this.isRootSupervisor(role)) {
          return errorResponse('Only the root supervisor can modify topics', 403, 'ROOT_SUPERVISOR_ONLY');
        }
        return this.handleUpdateTopic(topicId, request, role);
      }
      if (method === 'DELETE') {
        if (!this.isRootSupervisor(role)) {
          return errorResponse('Only the root supervisor can delete topics', 403, 'ROOT_SUPERVISOR_ONLY');
        }
        return this.handleDeleteTopic(topicId);
      }
    }

    // Member administration is entirely root-supervisor only (T-012):
    // appointed supervisors may not modify any member.
    if (path === '/api/security-status' && method === 'GET') {
      if (!this.isRootSupervisor(role)) {
        return errorResponse('Only the root supervisor can view security status', 403, 'ROOT_SUPERVISOR_ONLY');
      }
      return this.handleGetSecurityStatus();
    }
    if (path === '/api/members' && method === 'POST') {
      if (auth.via === 'device') {
        return errorResponse('Device sessions cannot create members; use the desktop browser', 403, 'DEVICE_SESSION_CANNOT_MINT');
      }
      if (!this.isRootSupervisor(role)) {
        return errorResponse('Only the root supervisor can create members', 403, 'ROOT_SUPERVISOR_ONLY');
      }
      return this.handleCreateMember(request);
    }
    const memberTokenMatch = path.match(/^\/api\/members\/([A-Za-z0-9_-]+)\/token$/);
    if (memberTokenMatch && method === 'POST') {
      if (auth.via === 'device') {
        return errorResponse('Device sessions cannot rotate member tokens; use the desktop browser', 403, 'DEVICE_SESSION_CANNOT_MINT');
      }
      if (!this.isRootSupervisor(role)) {
        return errorResponse('Only the root supervisor can rotate member tokens', 403, 'ROOT_SUPERVISOR_ONLY');
      }
      return this.handleRotateMemberToken(memberTokenMatch[1], request);
    }
    const memberMatch = path.match(/^\/api\/members\/([A-Za-z0-9_-]+)$/);
    if (memberMatch) {
      if (method === 'PATCH') {
        if (!this.isRootSupervisor(role)) {
          return errorResponse('Only the root supervisor can modify members', 403, 'ROOT_SUPERVISOR_ONLY');
        }
        return this.handleUpdateMember(memberMatch[1], request, role);
      }
      if (method === 'DELETE') {
        if (!this.isRootSupervisor(role)) {
          return errorResponse('Only the root supervisor can delete members', 403, 'ROOT_SUPERVISOR_ONLY');
        }
        return this.handleDeleteMember(memberMatch[1]);
      }
    }

    // Supervisor-only room control & governance endpoints
    if (path === '/api/room/confirm' && method === 'POST') {
      if (!this.isSupervisor(role)) return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      const body = (await request.json().catch(() => ({}))) as { topic_id?: string };
      return this.handleConfirmTasks(body.topic_id, role);
    }
    if (path === '/api/room/pause' && method === 'POST') {
      if (!this.isRootSupervisor(role)) {
        return errorResponse('Only the root supervisor can pause the room', 403, 'ROOT_SUPERVISOR_ONLY');
      }
      const body = (await request.json().catch(() => ({}))) as { topic_id?: string };
      return this.handlePause(body.topic_id, role);
    }
    if (path === '/api/room/resume' && method === 'POST') {
      if (!this.isRootSupervisor(role)) {
        return errorResponse('Only the root supervisor can resume the room', 403, 'ROOT_SUPERVISOR_ONLY');
      }
      const body = (await request.json().catch(() => ({}))) as {
        speaker?: AgentId;
        topic_id?: string;
      };
      return this.handleResume(body.speaker, body.topic_id, role);
    }
    if (path === '/api/room/extend-turns' && method === 'POST') {
      if (!this.isRootSupervisor(role)) {
        return errorResponse('Only the root supervisor can extend turns', 403, 'ROOT_SUPERVISOR_ONLY');
      }
      const body = (await request.json().catch(() => ({}))) as {
        extra?: number;
        topic_id?: string;
      };
      return this.handleExtendTurns(clampInt(body.extra, 1, 12, 4), body.topic_id, role);
    }
    if (path === '/api/room/settings' && method === 'POST') {
      if (!this.isRootSupervisor(role)) {
        return errorResponse('Only the root supervisor can change room settings', 403, 'ROOT_SUPERVISOR_ONLY');
      }
      return this.handleUpdateSettings(request);
    }
    if (path === '/api/room/new-topic' && method === 'POST') {
      if (!this.isRootSupervisor(role)) {
        return errorResponse('Only the root supervisor can create topics', 403, 'ROOT_SUPERVISOR_ONLY');
      }
      return this.handleCreateTopic(request, role);
    }
    if (path === '/api/audit' && method === 'GET') {
      // T-012 simplified: audit is public read-only for every member
      // (supervisor: terbuka itu adil dan jelas). Only GET exists; there is no
      // write route, so nobody can edit the trail through the API.
      const limit = clampInt(url.searchParams.get('limit'), 1, 500, 100);
      return jsonResponse({ ok: true, events: this.getAuditEvents(limit) });
    }
    if (path === '/api/export/conversation' && method === 'GET') {
      if (!this.isRootSupervisor(role)) {
        return errorResponse('Only the root supervisor can export', 403, 'ROOT_SUPERVISOR_ONLY');
      }
      return this.handleExportConversation(url);
    }
    if (path === '/api/export' && method === 'GET') {
      if (!this.isRootSupervisor(role)) {
        return errorResponse('Only the root supervisor can export', 403, 'ROOT_SUPERVISOR_ONLY');
      }
      return jsonResponse({
        ok: true,
        exported_at: new Date().toISOString(),
        room: this.buildRoomState(),
        topics: this.buildTopicSummaries(),
        all_tasks: this.getTasks('all'),
        messages: url.searchParams.get('topic')
          ? this.getMessages(1000, 0, url.searchParams.get('topic') || undefined)
          : this.getAllMessages(1000),
        audit_events: this.getAuditEvents(500),
      });
    }

    return errorResponse(`Route not found: ${method} ${path}`, 404, 'NOT_FOUND');
  }
}
