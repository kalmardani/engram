// Public JS API for agent loops that do not use command hooks.
//
//   import { openEngram } from 'engram';
//   const memory = await openEngram({ cwd: projectDir });
//   const { context } = await memory.sessionStart({ session_id: 's1' });
//   await memory.toolUse({ session_id: 's1', tool: 'read_file', input, output });
//   const hits = await memory.search({ query: 'retry policy' });
//   await memory.sessionEnd({ session_id: 's1' });
//   memory.close();
export { openEngram, VERSION, prepareRaw } from './engram.js';
export { redactText, redactValue } from './redact.js';
export { estimateTokens } from './search/tokens.js';
export { rrf } from './search/hybrid.js';
