// Builds server/src/ai/knowledge.json from the in-app manual (web/src/help) and the menu (web/src/nav.ts),
// so the Claude chat on the server can answer "how do I…" from the same text the Help screen shows.
// Run: npx tsx scripts/gen-ai-knowledge.ts   (the build runs it; a test fails if the file is stale)
import { writeFileSync } from 'node:fs';
import { buildKnowledge } from './ai-knowledge.js';

writeFileSync('server/src/ai/knowledge.json', JSON.stringify(buildKnowledge(), null, 1) + '\n');
console.log('wrote server/src/ai/knowledge.json');
