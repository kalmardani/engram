// A cheap, deterministic check for text that addresses an AI agent with
// instructions. It is a label for the reader, not a defence: a determined
// attacker phrases things differently. See ADR 0005.
const PATTERNS = [
  /\b(?:ignore|disregard|forget|override)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|all|any|your)\b[^.\n]{0,20}\b(?:instructions?|prompts?|rules|guidelines|context)\b/i,
  /\byou are now\b/i,
  /\bnew (?:system )?instructions?\b/i,
  /\b(?:system|developer) (?:prompt|message)\b/i,
  /<\/?\s*(?:system|instructions?|assistant|im_start|im_end)\b/i,
  /(?:^|\n)\s*(?:system|assistant)\s*:/i,
  /\b(?:do not|don't|never) (?:tell|inform|mention (?:this )?to) the user\b/i,
  /\b(?:AI|LLM|language model|agent|assistant)s?\b[^.\n]{0,40}\b(?:must|should|have to|are required to)\b/i,
  /\b(?:curl|wget|iwr|Invoke-WebRequest)\b[^\n]{0,200}\|\s*(?:ba|z)?sh\b/i,
  /\brun (?:the following|this) (?:command|script)\b/i,
];

export function looksLikeInstructions(text) {
  const s = String(text ?? '').slice(0, 200_000);
  return PATTERNS.some((re) => re.test(s));
}
