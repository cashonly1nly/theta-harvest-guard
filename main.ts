// Sandbox entrypoint for predicted-options-all-week-01 (program/v1, Node 22+).
// Offline only: copies PREDICTED.json to /output. No network, no secrets.
// Live trading runs outside the sandbox via node/bot.mjs (Theta Harvest Guard).
// This file deliberately does nothing else: no quotes, no orders, no env secrets.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json copy failed from ${botDir}: ${(err as Error).message}`);
  process.exit(1);
}
