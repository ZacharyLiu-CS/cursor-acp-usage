#!/usr/bin/env node
import { main } from '../src/cli.js';

process.stdout.on('error', (error) => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});

try {
  main();
} catch (error) {
  process.stderr.write(`cursor-acp-usage: ${error?.message ?? error}\n`);
  process.exitCode = 2;
}
