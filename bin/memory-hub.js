#!/usr/bin/env node
import { startHubHttpServer } from '../src/http-server.js';

function flag(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  const prefixed = process.argv.find((arg) => arg.startsWith(`${name}=`));
  return prefixed ? prefixed.slice(name.length + 1) : fallback;
}

const port = Number(flag('--port', process.env.AGENT_MEMORY_HUB_PORT ?? 3847));
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error('Invalid --port; expected an integer from 0 to 65535');
  process.exit(2);
}

try {
  const hub = await startHubHttpServer({
    dbPath: flag('--db', process.env.AGENT_MEMORY_DB),
    host: '127.0.0.1',
    port,
  });
  console.log(`Agent Memory Hub listening on ${hub.url}`);
  console.log(`Admin panel: ${hub.url}/admin`);
  console.log(`Database: ${hub.dbPath}`);
  console.log('Local-only HTTP. Stop with Ctrl+C.');
  const shutdown = () => {
    hub.server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} catch (error) {
  console.error('Failed to start Hub HTTP server:', error instanceof Error ? error.message : error);
  process.exit(1);
}
