// The package's public surface: what the adapter, the simulator and the spikes use. Internals (German analysis,
// pattern sources, the curated lists, Sinneinheiten defaults) are imported from their files by the tests only.
export type { ClassifiedPoint, HyphenationSource, HyphenLanguage } from './types.ts';
export { createHyphenator, neverHyphenateToken, render, type Hyphenator, type HyphenatorOptions } from './classify.ts';
export { createSenseRule, type SenseCosts } from './sense.ts';
