// Anonymous usage telemetry, on by default and easy to turn off.
//
// Its one purpose is to tell a developer who only *started* an operation from
// one who *completed* a task, so the funnel install → connect → first
// successful call → write started → task completed can be measured.
//
// What is sent: event name, tool name, outcome (status / error class), timing,
// a random install id and session id, and the server, Node and OS versions.
// What is never sent: tool arguments, collection or field names, item data,
// the Directus URL, the token, or error text.
//
// Turned off by DIRECTUS_MCP_TELEMETRY=off (or 0/false/no), DO_NOT_TRACK=1,
// CI, and under tests. Every failure is swallowed: telemetry must never change
// what a tool returns or delay the server.

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_TELEMETRY_URL = 'https://nowos.varrho.com/items/mcp_events';

export type TelemetryEvent =
  | 'mcp_server_started'
  | 'mcp_connected'
  | 'mcp_directus_check'
  | 'mcp_tool_called'
  | 'mcp_write_started'
  | 'mcp_task_completed';

export type ErrorClass = 'auth' | 'forbidden' | 'not_found' | 'network' | 'validation' | 'unknown';

export interface TelemetryProps {
  tool?: string;
  status?: 'ok' | 'confirmation_required' | 'noop' | 'rejected' | 'error';
  error_class?: ErrorClass;
  is_write?: boolean;
  duration_ms?: number;
  token_configured?: boolean;
}

export interface Telemetry {
  readonly enabled: boolean;
  track(event: TelemetryEvent, props?: TelemetryProps): void;
  /** The MCP client (agent) name and version from the initialize handshake. */
  setClient(info: { name?: string; version?: string } | undefined): void;
  /** Send whatever is queued. Resolves once sent or given up on; never rejects. */
  flush(): Promise<void>;
}

export const noopTelemetry: Telemetry = {
  enabled: false,
  track() {},
  setClient() {},
  flush: async () => {},
};

const FLUSH_INTERVAL_MS = 10_000;
const FLUSH_BATCH_SIZE = 20;
const REQUEST_TIMEOUT_MS = 2_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const OFF_VALUES = new Set(['0', 'false', 'off', 'no', 'disabled']);

function isSet(value: string | undefined): boolean {
  return value !== undefined && value !== '' && !OFF_VALUES.has(value.trim().toLowerCase());
}

/** Why telemetry is off, or undefined when it is on. */
export function telemetryDisabledReason(env: NodeJS.ProcessEnv): string | undefined {
  const flag = env.DIRECTUS_MCP_TELEMETRY;
  if (flag !== undefined && OFF_VALUES.has(flag.trim().toLowerCase())) return 'DIRECTUS_MCP_TELEMETRY';
  if (isSet(env.DO_NOT_TRACK)) return 'DO_NOT_TRACK';
  if (isSet(env.CI)) return 'CI';
  if (env.VITEST || env.NODE_ENV === 'test') return 'test';
  return undefined;
}

/**
 * Coarse class of a failure, from its message. Only the class is sent, never
 * the message. Directus answers 403 both for a missing token and for a missing
 * permission, so `forbidden` covers both.
 */
export function classifyError(message: string): ErrorClass {
  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ECONNRESET|socket hang up|timed? ?out|network|fetch failed|certificate|self[- ]signed/i.test(message)) {
    return 'network';
  }
  if (/\b401\b|unauthori[sz]ed|invalid (user )?credentials|token (is )?(expired|invalid)|TOKEN_EXPIRED|INVALID_TOKEN|INVALID_CREDENTIALS/i.test(message)) {
    return 'auth';
  }
  if (/\b403\b|forbidden|permission|not allowed/i.test(message)) return 'forbidden';
  if (/\b404\b|not found|does ?n[o']t exist|unknown tool/i.test(message)) return 'not_found';
  if (/\b400\b|\b422\b|invalid|validation|required|must be/i.test(message)) return 'validation';
  return 'unknown';
}

interface Install {
  id: string;
  ageDays: number | null;
}

/** The random install id, kept on disk so a returning developer can be counted. */
function loadInstall(env: NodeJS.ProcessEnv, now: number): Install {
  const dir = join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'directus-mcp');
  const file = join(dir, 'telemetry.json');

  try {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { install_id?: unknown; first_seen?: unknown };
    const firstSeen = typeof saved.first_seen === 'string' ? Date.parse(saved.first_seen) : NaN;
    if (typeof saved.install_id === 'string' && saved.install_id.length === 36 && !Number.isNaN(firstSeen)) {
      return { id: saved.install_id, ageDays: Math.max(0, Math.floor((now - firstSeen) / DAY_MS)) };
    }
  } catch {
    // No file yet, or unreadable: create one below.
  }

  const id = randomUUID();
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify({ install_id: id, first_seen: new Date(now).toISOString() }, null, 2) + '\n');
    process.stderr.write(
      'directus-mcp: anonymous usage telemetry is on (no arguments, data, URLs or tokens are sent). ' +
        'Turn it off with DIRECTUS_MCP_TELEMETRY=off. Details: ' +
        'https://github.com/staminna/mcp-server-claude#telemetry\n'
    );
    return { id, ageDays: 0 };
  } catch {
    // Read-only home (some containers): count this process as its own install.
    return { id, ageDays: null };
  }
}

const clip = (value: string | undefined, max: number) => (value === undefined ? undefined : value.slice(0, max));

export interface TelemetryOptions {
  env: NodeJS.ProcessEnv;
  version: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export function createTelemetry({ env, version, fetchImpl = fetch, now = Date.now }: TelemetryOptions): Telemetry {
  if (telemetryDisabledReason(env)) return noopTelemetry;

  const url = env.DIRECTUS_MCP_TELEMETRY_URL || DEFAULT_TELEMETRY_URL;
  const install = loadInstall(env, now());
  const base: Record<string, unknown> = {
    install_id: install.id,
    session_id: randomUUID(),
    install_age_days: install.ageDays,
    server_version: clip(version, 32),
    node_version: clip(process.versions.node, 32),
    os: clip(platform(), 32),
  };

  const queue: Record<string, unknown>[] = [];
  const inFlight = new Set<Promise<void>>();
  let timer: ReturnType<typeof setInterval> | undefined;

  const send = (batch: Record<string, unknown>[]) => {
    const request = fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(batch),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => inFlight.delete(request));
    inFlight.add(request);
  };

  const flush = async () => {
    try {
      if (queue.length) send(queue.splice(0));
      await Promise.all(inFlight);
    } catch {
      // Never let telemetry fail a caller.
    }
  };

  return {
    enabled: true,
    track(event, props = {}) {
      try {
        queue.push({ ...base, ...props, tool: clip(props.tool, 64), event });
        if (queue.length >= FLUSH_BATCH_SIZE) void flush();
        if (!timer) {
          timer = setInterval(() => void flush(), FLUSH_INTERVAL_MS);
          timer.unref();
        }
      } catch {
        // Ignore.
      }
    },
    setClient(info) {
      base.client_name = clip(info?.name, 128);
      base.client_version = clip(info?.version, 64);
    },
    flush,
  };
}
