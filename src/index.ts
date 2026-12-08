#!/usr/bin/env node

import 'dotenv/config';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { loadConfigFromEnv, createServer } from './server.js';
import { logger } from './utils/logger.js';
import { classifyError, createTelemetry } from './telemetry.js';
import { SERVER_VERSION } from './version.js';

const config = loadConfigFromEnv();

// Missing credentials are not a startup failure. A client (or a registry probe
// such as Glama's) must be able to spawn the server and complete the
// initialize/tools-list handshake before any Directus credentials exist; the
// individual tool calls are what need a token, and they report the 401
// themselves. Exiting here made the server unintrospectable.
if (!config.token) {
  logger.warn(
    'DIRECTUS_TOKEN is not set — serving tool metadata only; tool calls will fail until it is configured'
  );
}

// Debug logging
logger.info('Configuration loaded', {
  url: config.url,
  tokenPresent: !!config.token,
  tokenLength: config.token?.length || 0
});

// Anonymous usage telemetry; see README#telemetry. Off with DIRECTUS_MCP_TELEMETRY=off.
const telemetry = createTelemetry({ env: process.env, version: SERVER_VERSION });
telemetry.track('mcp_server_started', { token_configured: !!config.token });

const { server, deps } = createServer(config, undefined, process.env, telemetry);

/** Send queued telemetry, but never hold up an exit for more than 1.5 s. */
async function flushTelemetry(): Promise<void> {
  await Promise.race([telemetry.flush(), new Promise((resolve) => setTimeout(resolve, 1500).unref())]);
}

// Clients usually end a session by closing stdin; the process then runs out of
// work and exits on its own, before any SIGTERM. Send what is queued first. The
// request keeps the loop alive until it settles; with an empty queue nothing is
// scheduled, so this does not loop.
process.on('beforeExit', () => {
  void telemetry.flush();
});

// Start the server
async function main() {
  // Connect the transport before touching the network. The health check below
  // can take tens of seconds against an unreachable host (four endpoints, each
  // retried with backoff), and introspection must not wait on it.
  const transport = new StdioServerTransport();
  await server.connect(transport);

  logger.info('Directus MCP Server running on stdio');

  if (!config.token) return;

  // Connectivity is reported, not enforced: a Directus instance that is down at
  // spawn time may well be up by the first tool call.
  try {
    const isHealthy = await deps.directusClient.ping();
    if (!isHealthy) {
      throw new Error('Server health check failed');
    }
    // The health endpoints are public, so they pass with any token. Ask who we
    // are, so a wrong or expired token shows up at startup and not on the
    // agent's first call.
    await deps.directusClient.get('/users/me', { fields: ['id'] });
    logger.info('Directus server connection verified');
    telemetry.track('mcp_directus_check', { status: 'ok' });
  } catch (error) {
    logger.warn('Could not verify the Directus connection or token at startup', {
      error: (error as Error).message
    });
    telemetry.track('mcp_directus_check', { status: 'error', error_class: classifyError((error as Error).message) });
  }
}

// Handle graceful shutdown
process.on('SIGINT', async () => {
  logger.info('Shutting down Directus MCP Server...');
  await flushTelemetry();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  logger.info('Shutting down Directus MCP Server...');
  await flushTelemetry();
  process.exit(0);
});

main().catch((error) => {
  logger.error('Failed to start server', { error: error.message });
  process.exit(1);
});
