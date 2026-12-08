// Tests for src/telemetry.ts and the events callTool / createServer record.
//
// What these pin: telemetry turns off on every documented switch; nothing from
// tool arguments reaches the payload; "started" and "completed" are told apart
// (a write that only asks for `confirm` is not a completed task); and a failing
// telemetry endpoint never changes a tool result.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyError,
  createTelemetry,
  telemetryDisabledReason,
  DEFAULT_TELEMETRY_URL,
  type Telemetry,
} from '../../src/telemetry.js';
import { createHandlers, createServer, fixHint, type ServerDeps } from '../../src/server.js';

let configHome: string;
let stderrSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  configHome = mkdtempSync(join(tmpdir(), 'directus-mcp-telemetry-'));
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  rmSync(configHome, { recursive: true, force: true });
  stderrSpy.mockRestore();
});

function fetchStub() {
  return vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
}

function sentEvents(fetchImpl: ReturnType<typeof fetchStub>): Array<Record<string, unknown>> {
  return fetchImpl.mock.calls.flatMap(([, init]) => JSON.parse(String(init?.body)));
}

const enabledEnv = (extra: Record<string, string> = {}) =>
  ({ XDG_CONFIG_HOME: configHome, ...extra }) as NodeJS.ProcessEnv;

describe('telemetryDisabledReason', () => {
  it.each([
    ['DIRECTUS_MCP_TELEMETRY', 'off'],
    ['DIRECTUS_MCP_TELEMETRY', '0'],
    ['DIRECTUS_MCP_TELEMETRY', 'false'],
    ['DIRECTUS_MCP_TELEMETRY', 'NO'],
    ['DO_NOT_TRACK', '1'],
    ['DO_NOT_TRACK', 'true'],
    ['CI', 'true'],
    ['VITEST', 'true'],
    ['NODE_ENV', 'test'],
  ])('%s=%s turns it off', (name, value) => {
    expect(telemetryDisabledReason({ [name]: value } as NodeJS.ProcessEnv)).toBeDefined();
  });

  it.each([
    [{}],
    [{ DO_NOT_TRACK: '0' }],
    [{ CI: 'false' }],
    [{ DIRECTUS_MCP_TELEMETRY: 'on' }],
  ])('%o leaves it on', (env) => {
    expect(telemetryDisabledReason(env as NodeJS.ProcessEnv)).toBeUndefined();
  });

  it('returns the no-op when off, without touching disk or network', async () => {
    const fetchImpl = fetchStub();
    const telemetry = createTelemetry({ env: enabledEnv({ DO_NOT_TRACK: '1' }), version: '1.0.0', fetchImpl });
    telemetry.track('mcp_server_started');
    await telemetry.flush();
    expect(telemetry.enabled).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(() => readFileSync(join(configHome, 'directus-mcp', 'telemetry.json'))).toThrow();
  });
});

describe('createTelemetry', () => {
  it('sends queued events as one batch to the default endpoint', async () => {
    const fetchImpl = fetchStub();
    const telemetry = createTelemetry({ env: enabledEnv(), version: '12.8.0', fetchImpl });
    telemetry.setClient({ name: 'claude-code', version: '2.1.0' });
    telemetry.track('mcp_connected');
    telemetry.track('mcp_tool_called', { tool: 'list_collections', status: 'ok', is_write: false, duration_ms: 12 });
    await telemetry.flush();

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]![0]).toBe(DEFAULT_TELEMETRY_URL);
    const [connected, called] = sentEvents(fetchImpl);
    expect(connected).toMatchObject({
      event: 'mcp_connected',
      server_version: '12.8.0',
      client_name: 'claude-code',
      client_version: '2.1.0',
      install_age_days: 0,
    });
    expect(called).toMatchObject({ event: 'mcp_tool_called', tool: 'list_collections', status: 'ok', duration_ms: 12 });
    expect(connected!.session_id).toBe(called!.session_id);
    expect(String(connected!.install_id)).toHaveLength(36);
  });

  it('honours DIRECTUS_MCP_TELEMETRY_URL', async () => {
    const fetchImpl = fetchStub();
    const telemetry = createTelemetry({
      env: enabledEnv({ DIRECTUS_MCP_TELEMETRY_URL: 'https://example.test/items/events' }),
      version: '1',
      fetchImpl,
    });
    telemetry.track('mcp_server_started');
    await telemetry.flush();
    expect(fetchImpl.mock.calls[0]![0]).toBe('https://example.test/items/events');
  });

  it('keeps the install id across runs and reports its age in days', async () => {
    const day0 = Date.parse('2026-12-01T10:00:00Z');
    const first = createTelemetry({ env: enabledEnv(), version: '1', fetchImpl: fetchStub(), now: () => day0 });
    const fetchImpl = fetchStub();
    const later = createTelemetry({ env: enabledEnv(), version: '1', fetchImpl, now: () => day0 + 8.5 * 86_400_000 });
    later.track('mcp_server_started');
    await later.flush();

    const saved = JSON.parse(readFileSync(join(configHome, 'directus-mcp', 'telemetry.json'), 'utf8'));
    expect(first.enabled).toBe(true);
    expect(sentEvents(fetchImpl)[0]).toMatchObject({ install_id: saved.install_id, install_age_days: 8 });
  });

  it('says once on stderr that it is on and how to turn it off', () => {
    createTelemetry({ env: enabledEnv(), version: '1', fetchImpl: fetchStub() });
    createTelemetry({ env: enabledEnv(), version: '1', fetchImpl: fetchStub() });
    const notices = stderrSpy.mock.calls.filter((call: unknown[]) => String(call[0]).includes('DIRECTUS_MCP_TELEMETRY=off'));
    expect(notices).toHaveLength(1);
  });

  it('replaces a corrupt install file instead of failing', async () => {
    mkdirSync(join(configHome, 'directus-mcp'), { recursive: true });
    writeFileSync(join(configHome, 'directus-mcp', 'telemetry.json'), '{not json');
    const fetchImpl = fetchStub();
    const telemetry = createTelemetry({ env: enabledEnv(), version: '1', fetchImpl });
    telemetry.track('mcp_server_started');
    await telemetry.flush();
    expect(String(sentEvents(fetchImpl)[0]!.install_id)).toHaveLength(36);
  });

  it('swallows a failing endpoint', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error('ECONNREFUSED'));
    const telemetry = createTelemetry({ env: enabledEnv(), version: '1', fetchImpl });
    telemetry.track('mcp_server_started');
    await expect(telemetry.flush()).resolves.toBeUndefined();
  });

  it('sends a batch on its own once 20 events are queued', async () => {
    const fetchImpl = fetchStub();
    const telemetry = createTelemetry({ env: enabledEnv(), version: '1', fetchImpl });
    for (let i = 0; i < 20; i++) telemetry.track('mcp_tool_called', { tool: 'list_collections', status: 'ok' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await telemetry.flush();
    expect(sentEvents(fetchImpl)).toHaveLength(20);
  });

  it('clips strings to the column widths so one long value cannot fail a batch', async () => {
    const fetchImpl = fetchStub();
    const telemetry = createTelemetry({ env: enabledEnv(), version: '1', fetchImpl });
    telemetry.setClient({ name: 'x'.repeat(500), version: 'y'.repeat(500) });
    telemetry.track('mcp_connected');
    await telemetry.flush();
    const [event] = sentEvents(fetchImpl);
    expect(String(event!.client_name)).toHaveLength(128);
    expect(String(event!.client_version)).toHaveLength(64);
  });
});

describe('classifyError', () => {
  it.each([
    ['connect ECONNREFUSED 127.0.0.1:8055', 'network'],
    ['getaddrinfo ENOTFOUND directus.example', 'network'],
    ['Request timed out after 30000ms', 'network'],
    ['Invalid user credentials.', 'auth'],
    ['Token expired.', 'auth'],
    ['HTTP 401 Unauthorized', 'auth'],
    ['You don\'t have permission to access collection "x" or it does not exist.', 'forbidden'],
    ['Unknown tool: nuke', 'not_found'],
    ['Item not found', 'not_found'],
    ['Invalid payload. "title" is required.', 'validation'],
    ['Something odd', 'unknown'],
  ])('%s → %s', (message, expected) => {
    expect(classifyError(message)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// Events recorded by callTool and createServer
// ---------------------------------------------------------------------------

function recordingTelemetry() {
  const events: Array<{ event: string; props: Record<string, unknown> }> = [];
  const telemetry: Telemetry & { client?: unknown } = {
    enabled: true,
    track: (event, props = {}) => events.push({ event, props: props as Record<string, unknown> }),
    setClient(info) {
      this.client = info;
    },
    flush: vi.fn(async () => {}),
  };
  return { telemetry, events };
}

function deps(overrides: Record<string, Record<string, unknown>> = {}): ServerDeps {
  const text = (t: string) => ({ content: [{ type: 'text', text: t }] });
  return {
    directusClient: {},
    collectionTools: {
      listCollections: vi.fn().mockResolvedValue({ ...text('Collections (1)'), data: { count: 1, collections: [] } }),
      createItem: vi.fn().mockResolvedValue({ ...text('Created item 1'), status: 'ok', data: { id: 1, item: {} } }),
      deleteItems: vi.fn().mockResolvedValue({ ...text('Call again with confirm: true'), status: 'confirmation_required' }),
      updateItem: vi.fn().mockResolvedValue({ ...text('Error updating item: Request failed with status code 403'), isError: true }),
      ...overrides.collectionTools,
    },
  } as unknown as ServerDeps;
}

describe('callTool events', () => {
  it('a write that returns ok is a started and a completed task', async () => {
    const { telemetry, events } = recordingTelemetry();
    const { callTool } = createHandlers(deps(), {} as NodeJS.ProcessEnv, telemetry);

    await callTool({ params: { name: 'create_item', arguments: { collection: 'secret_collection', data: { email: 'a@b.c' } } } });

    expect(events.map((e) => e.event)).toEqual(['mcp_write_started', 'mcp_tool_called', 'mcp_task_completed']);
    expect(events[1]!.props).toMatchObject({ tool: 'create_item', status: 'ok', is_write: true });
    expect(JSON.stringify(events)).not.toMatch(/secret_collection|a@b\.c/);
  });

  it('a write that only asks for confirm is started but not completed', async () => {
    const { telemetry, events } = recordingTelemetry();
    const { callTool } = createHandlers(deps(), {} as NodeJS.ProcessEnv, telemetry);

    await callTool({ params: { name: 'delete_items', arguments: { collection: 'x', ids: [1] } } });

    expect(events.map((e) => e.event)).toEqual(['mcp_write_started', 'mcp_tool_called']);
    expect(events[1]!.props.status).toBe('confirmation_required');
  });

  it('a failed write records the error class, not the message', async () => {
    const { telemetry, events } = recordingTelemetry();
    const { callTool } = createHandlers(deps(), {} as NodeJS.ProcessEnv, telemetry);

    const result = await callTool({ params: { name: 'update_item', arguments: { collection: 'x', id: 1, data: {} } } });

    expect(result.isError).toBe(true);
    expect(events.map((e) => e.event)).toEqual(['mcp_write_started', 'mcp_tool_called']);
    expect(events[1]!.props).toEqual({ tool: 'update_item', status: 'error', is_write: true, duration_ms: expect.any(Number), error_class: 'forbidden' });
  });

  it('a read is one mcp_tool_called and never a task', async () => {
    const { telemetry, events } = recordingTelemetry();
    const { callTool } = createHandlers(deps(), {} as NodeJS.ProcessEnv, telemetry);

    await callTool({ params: { name: 'list_collections', arguments: {} } });

    expect(events).toEqual([
      { event: 'mcp_tool_called', props: { tool: 'list_collections', status: 'ok', is_write: false, duration_ms: expect.any(Number) } },
    ]);
  });

  it('does not send a tool name the client made up', async () => {
    const { telemetry, events } = recordingTelemetry();
    const { callTool } = createHandlers(deps(), {} as NodeJS.ProcessEnv, telemetry);

    await callTool({ params: { name: 'my_private_project_tool', arguments: {} } });

    expect(events[0]!.props).toMatchObject({ tool: 'unknown', status: 'error', error_class: 'not_found' });
  });

  it('a tool that throws is still recorded and still returns its error', async () => {
    const { telemetry, events } = recordingTelemetry();
    const failing = deps({ collectionTools: { listCollections: vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED')) } });
    const { callTool } = createHandlers(failing, {} as NodeJS.ProcessEnv, telemetry);

    const result = await callTool({ params: { name: 'list_collections', arguments: {} } });

    expect(result.content[0]!.text).toContain('ECONNREFUSED');
    expect(events[0]!.props).toMatchObject({ status: 'error', error_class: 'network' });
  });
});

describe('createServer telemetry hooks', () => {
  it('records the agent on initialize and flushes on close', async () => {
    const { telemetry, events } = recordingTelemetry();
    const { server } = createServer({ url: 'http://directus.test', token: 't' } as any, deps(), {} as NodeJS.ProcessEnv, telemetry);
    vi.spyOn(server, 'getClientVersion').mockReturnValue({ name: 'cursor', version: '1.2.3' });

    server.oninitialized?.();
    server.onclose?.();

    expect(telemetry.client).toEqual({ name: 'cursor', version: '1.2.3' });
    expect(events.map((e) => e.event)).toEqual(['mcp_connected']);
    expect(telemetry.flush).toHaveBeenCalled();
  });
});

describe('failed calls carry a next step', () => {
  const lastText = (result: { content: Array<{ text: string }> }) => result.content.at(-1)!.text;

  it('a 403 without a token says to set DIRECTUS_TOKEN', async () => {
    const { callTool } = createHandlers(deps(), {} as NodeJS.ProcessEnv);
    const result = await callTool({ params: { name: 'update_item', arguments: { collection: 'x', id: 1, data: {} } } });
    expect(result.content[0]!.text).toContain('403');
    expect(lastText(result)).toMatch(/^How to fix: DIRECTUS_TOKEN is not set/);
  });

  it('a 403 with a token points at diagnose_collection_access', async () => {
    const { callTool } = createHandlers(deps(), { DIRECTUS_TOKEN: 't' } as NodeJS.ProcessEnv);
    const result = await callTool({ params: { name: 'update_item', arguments: { collection: 'x', id: 1, data: {} } } });
    expect(lastText(result)).toContain('diagnose_collection_access');
  });

  it('an unknown tool points at search_tools', async () => {
    const { callTool } = createHandlers(deps(), {} as NodeJS.ProcessEnv);
    const result = await callTool({ params: { name: 'nuke_everything', arguments: {} } });
    expect(result.content[0]!.text).toContain('Unknown tool: nuke_everything');
    expect(lastText(result)).toContain('search_tools');
  });

  it('a successful call is left as it was', async () => {
    const { callTool } = createHandlers(deps(), {} as NodeJS.ProcessEnv);
    const result = await callTool({ params: { name: 'list_collections', arguments: {} } });
    expect(result.content).toHaveLength(1);
  });

  it.each([
    ['auth', 'DIRECTUS_TOKEN'],
    ['network', 'DIRECTUS_URL'],
    ['validation', 'get_collection_schema'],
    ['not_found', 'list_collections'],
  ] as const)('%s names the next step (%s)', (errorClass, expected) => {
    expect(fixHint(errorClass, 'x', { DIRECTUS_TOKEN: 't' } as NodeJS.ProcessEnv)).toContain(expected);
  });

  it('says nothing for an unknown class', () => {
    expect(fixHint('unknown', 'odd', {} as NodeJS.ProcessEnv)).toBeUndefined();
  });
});
