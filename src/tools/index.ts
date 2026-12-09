import { meterTools } from './meters.js';
import type { ToolModule } from './types.js';

export type { ToolModule } from './types.js';

/** Every tool module the server exposes. Add new modules here. */
export const defaultToolModules: readonly ToolModule[] = [meterTools];
