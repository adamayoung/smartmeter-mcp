import { createRequire } from 'node:module';

// Resolved relative to this file, so it works from both src/ (tsx) and dist/ (node).
const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { name: string; version: string };

export const SERVER_NAME = pkg.name;
export const SERVER_VERSION = pkg.version;
