#!/usr/bin/env node
// healwright CLI entry. The sources are TypeScript run through tsx (as the studio is).
import { register } from 'tsx/esm/api';

register();
try {
  const { main } = await import('../src/cli/main.ts');
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  console.error(`healwright: ${e?.stack ?? e}`);
  process.exitCode = 2;
}
