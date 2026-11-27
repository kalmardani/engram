// Back of the envelope numbers for DEVELOPER.md. Run with `node docs/envelope.js`.
// Every input is an assumption written next to its value; the caps match the
// constants in the code (src/compress/model.js, src/retrieve/layers.js).

const A = {
  toolCallsPerSession: 60, // a working session of a coding agent
  meanRawChars: 4000, // mean tool input plus output after redaction
  shareAboveMinChars: 0.7, // share of events above compress_min_chars (400)
  perEventCapChars: 6000, // head plus tail sent to the model per event
  batchCapChars: 24000, // events per model call are packed up to this
  batchMaxEvents: 8,
  systemPromptChars: 2600,
  charsPerToken: 4, // rough English and code average
  noteTokens: 90, // one structured note as JSON output
  priceInPerM: 3, // USD per million input tokens, assumption
  priceOutPerM: 15, // USD per million output tokens, assumption
  smallInPerM: 1,
  smallOutPerM: 5,
  embedTokensPerNote: 120,
  embedPricePerM: 0.02,
  gzipRatio: 4,
  sessionsPerDay: 3,
  maxAgeDays: 90,
  embedDim: 1536,
  indexBudgetTokens: 250,
};

const compressed = Math.round(A.toolCallsPerSession * A.shareAboveMinChars);
const perEventSent = Math.min(A.meanRawChars, A.perEventCapChars);
const eventsPerBatch = Math.min(A.batchMaxEvents, Math.floor(A.batchCapChars / perEventSent));
const calls = Math.ceil(compressed / eventsPerBatch) + 1; // plus one session summary
const inChars = compressed * perEventSent + calls * A.systemPromptChars;
const inTokens = Math.round(inChars / A.charsPerToken);
const outTokens = compressed * A.noteTokens + 150;
const cost = (inP, outP) => (inTokens * inP + outTokens * outP) / 1e6;
const rawTokensSession = Math.round((A.toolCallsPerSession * A.meanRawChars) / A.charsPerToken);
const notesSession = A.toolCallsPerSession + 1;
const notes90 = notesSession * A.sessionsPerDay * A.maxAgeDays;
const rawBytes90 = (A.toolCallsPerSession * A.meanRawChars * A.sessionsPerDay * A.maxAgeDays) / A.gzipRatio;
const noteBytes90 = notes90 * 700;
const vecBytes90 = notes90 * A.embedDim * 4;
const cosineMults = notes90 * A.embedDim;

const rows = [
  ['tool events per session', A.toolCallsPerSession],
  ['events sent to the model', compressed],
  ['events per model call', eventsPerBatch],
  ['model calls per session (with summary)', calls],
  ['model input tokens per session', inTokens],
  ['model output tokens per session', outTokens],
  ['cost per session at 3 and 15 USD per M', cost(A.priceInPerM, A.priceOutPerM).toFixed(3)],
  ['cost per session at 1 and 5 USD per M', cost(A.smallInPerM, A.smallOutPerM).toFixed(3)],
  ['embedding cost per session USD', ((notesSession * A.embedTokensPerNote * A.embedPricePerM) / 1e6).toFixed(5)],
  ['raw tool output tokens per session', rawTokensSession],
  ['level 0 index tokens per session start', A.indexBudgetTokens],
  ['notes kept at max age', notes90],
  ['raw store MB at max age (gzip)', (rawBytes90 / 1e6).toFixed(1)],
  ['note store MB at max age', (noteBytes90 / 1e6).toFixed(1)],
  ['vector store MB at max age', (vecBytes90 / 1e6).toFixed(1)],
  ['multiplications per brute force vector query', cosineMults],
];
for (const [k, v] of rows) console.log(`${k.padEnd(46)} ${v}`);
