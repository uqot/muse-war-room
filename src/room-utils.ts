import type { AgentColor, AgentId, MessageTarget } from './types';

export const AGENT_COLOR_PALETTE: AgentColor[] = [
  'teal',
  'amber',
  'indigo',
  'rose',
  'emerald',
  'violet',
  'sky',
  'slate',
];

export const RESERVED_AGENT_IDS = new Set([
  'supervisor',
  'system',
  'all',
  'admin',
  'root',
  'everyone',
  'both',
]);

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

export function errorResponse(message: string, status = 400, code = 'BAD_REQUEST'): Response {
  return jsonResponse({ ok: false, error: message, code }, status);
}

export function timingSafeEquals(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const bufA = encoder.encode(a);
  const bufB = encoder.encode(b);
  if (bufA.byteLength !== bufB.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < bufA.byteLength; i++) {
    diff |= bufA[i] ^ bufB[i];
  }
  return diff === 0;
}

export function isUsableSecret(secret: string | undefined): secret is string {
  if (!secret) return false;
  const trimmed = secret.trim();
  if (trimmed.length < 16) return false;
  if (trimmed.startsWith('replace-with-')) return false;
  return true;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function generateHighEntropyToken(prefix = 'mwr'): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let body = '';
  for (const b of bytes) {
    body += alphabet[b % alphabet.length];
  }
  // 24 random bytes -> add 12 more hex chars for >192-bit entropy
  const extra = new Uint8Array(8);
  crypto.getRandomValues(extra);
  const tail = Array.from(extra, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${body}${tail}`;
}

export function sanitizeAgentId(raw: string): string | null {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_-]/g, '');
  if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(slug)) return null;
  if (RESERVED_AGENT_IDS.has(slug)) return null;
  return slug;
}

export function normalizeAgentColor(raw: unknown, fallbackIndex = 0): AgentColor {
  if (typeof raw === 'string' && (AGENT_COLOR_PALETTE as string[]).includes(raw)) {
    return raw as AgentColor;
  }
  return AGENT_COLOR_PALETTE[Math.abs(fallbackIndex) % AGENT_COLOR_PALETTE.length];
}

export function nextParticipant(current: AgentId, enabledIds: AgentId[]): AgentId | null {
  if (enabledIds.length === 0) return null;
  if (enabledIds.length === 1) return enabledIds[0];
  const idx = enabledIds.indexOf(current);
  if (idx === -1) return enabledIds[0];
  return enabledIds[(idx + 1) % enabledIds.length];
}

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (value === null || value === undefined || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function utcDayKey(ts = Date.now()): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/**
 * Deterministic SHA-256 scope hash binding task confirmation to exact scope fields.
 * Any mutation to title, description, forbidden rules, deliverable, or assignee
 * produces a different hash and invalidates prior Supervisor confirmation.
 */
export async function computeTaskScopeHash(fields: {
  title: string;
  description: string;
  forbidden: string;
  deliverable: string;
  assignee: AgentId;
}): Promise<string> {
  const canonical = JSON.stringify({
    assignee: fields.assignee,
    deliverable: fields.deliverable.trim(),
    description: fields.description.trim(),
    forbidden: fields.forbidden.trim(),
    title: fields.title.trim(),
  });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  const bytes = new Uint8Array(digest);
  return Array.from(bytes.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function detectMentionTarget(
  content: string,
  agents: Array<{ id: AgentId; name: string }>,
  supervisorName: string,
  explicitTarget?: MessageTarget
): MessageTarget {
  const validIds = new Set<string>(['all', 'supervisor', ...agents.map((a) => a.id)]);
  if (explicitTarget && validIds.has(explicitTarget)) {
    return explicitTarget;
  }

  const lower = content.toLowerCase();

  const mentionsAll =
    /@(all|both|everyone|semua|berdua)\b/i.test(content) ||
    content.includes('@berdua') ||
    content.includes('@semua');
  if (mentionsAll) return 'all';

  const matchedAgents: AgentId[] = [];
  for (const ag of agents) {
    const idLower = ag.id.toLowerCase();
    const idCompact = idLower.replace(/[_-]+/g, '');
    const nameLower = ag.name.toLowerCase().trim();
    const nameCompact = nameLower.replace(/\s+/g, '');

    const hit =
      lower.includes(`@${idLower}`) ||
      (idCompact !== idLower && lower.includes(`@${idCompact}`)) ||
      (nameLower.length > 0 && lower.includes(`@${nameLower}`)) ||
      (nameCompact.length > 0 && nameCompact !== nameLower && lower.includes(`@${nameCompact}`));

    if (hit) {
      matchedAgents.push(ag.id);
    }
  }

  if (matchedAgents.length > 1) return 'all';
  if (matchedAgents.length === 1) return matchedAgents[0];

  const supLower = supervisorName.toLowerCase().trim();
  if (
    lower.includes('@supervisor') ||
    content.includes('@admin') ||
    (supLower.length > 0 && lower.includes(`@${supLower}`))
  ) {
    return 'supervisor';
  }

  return 'all';
}
