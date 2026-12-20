import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { hubMessage } from './hubMessages.js';

const SERVER = new URL('../../server/', import.meta.url);

// Never shown in the UI: answers to API tokens and MCP clients, startup errors.
const NOT_SHOWN = new Set([
  'routes/mcp.ts', 'routes/publicApi.ts', 'middleware/apiToken.ts',
  'utils/clientIp.ts', 'utils/logger.ts', 'database/connection.ts',
]);

/** Every error text written in the server, `${...}` replaced by a number. */
function serverMessages(): string[] {
  const found = new Set<string>();
  const literal = String.raw`('(?:[^'\\]|\\.)*'|\`[^\`]*\`)`;
  const patterns = [
    new RegExp(String.raw`\b(?:error|reason): ${literal}`, 'g'),
    new RegExp(String.raw`ok: (?:true|false), message: ${literal}`, 'g'),
    new RegExp(String.raw`new \w*Error\(${literal}`, 'g'),
  ];
  for (const file of readdirSync(SERVER, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts') || file.endsWith('.test.ts') || NOT_SHOWN.has(file)) continue;
    const source = readFileSync(new URL(file, SERVER), 'utf8');
    for (const pattern of patterns) {
      for (const [, quoted] of source.matchAll(pattern)) {
        const text = quoted.slice(1, -1).replace(/\$\{[^}]*\}/g, '1');
        // Codes between the hub and its agents (bad_token), GitHub and webhook statuses.
        if (/^\w+$/.test(text) || /^(GitHub Tags API|HTTP) /.test(text)) continue;
        found.add(text);
      }
    }
  }
  return [...found];
}

test('every error of the hub has a French text', () => {
  const messages = serverMessages();
  assert.ok(messages.length > 60, `only ${messages.length} messages found: did the server code change shape?`);
  // Built from pieces, the scan can't complete these two.
  const skipped = new Set(['Two-factor sign-in is already 1', '1 required']);
  const missing = messages.filter((m) => !skipped.has(m) && hubMessage(m, 'fr') === m);
  assert.deepEqual(missing, []);
});

test('texts with a value, and texts the scan does not see', () => {
  const cases: [string, string][] = [
    ['Too many failed attempts. Try again in 15 min.', "Trop d'échecs. Réessayez dans 15 min."],
    ['Password must be at least 8 characters', 'Le mot de passe doit avoir au moins 8 caractères'],
    ['Username must be at most 64 characters', "Le nom d'utilisateur doit avoir au plus 64 caractères"],
    ['Wrong, expired or already used code. Try the next one.', 'Code faux, expiré ou déjà utilisé. Essayez avec le suivant.'],
    ['Two-factor sign-in is already on', 'La double authentification est déjà activée'],
    ['username and password required', "Champs obligatoires : nom d'utilisateur, mot de passe"],
    ['name is required', 'Nom : obligatoire'],
    ['process_match is longer than 120 characters', 'Processus à surveiller : 120 caractères au plus'],
    ['rule 2: model flag must look like --model', 'Règle 2, option du modèle : doit ressembler à --model'],
    ['endpoint 1 is not a URL', "Adresse 1 : ce n'est pas une URL"],
    ['gpus["h:0"].temp must be a number between 0 and 10000, or null', 'Seuil « temp » : un nombre entre 0 et 10000, ou rien'],
    ['no recent process snapshot from this agent (capability disabled or agent offline)', 'Pas de liste récente des processus (agent hors ligne ou fonction désactivée)'],
    ['Too Many Requests', 'Trop de requêtes, réessayez dans une minute'],
  ];
  for (const [english, french] of cases) assert.equal(hubMessage(english, 'fr'), french);
});

test('English stays as sent, and an unknown text too', () => {
  assert.equal(hubMessage('Invalid credentials', 'en'), 'Invalid credentials');
  assert.equal(hubMessage('ECONNREFUSED 10.0.0.1', 'fr'), 'ECONNREFUSED 10.0.0.1');
  assert.equal(hubMessage('constructor', 'fr'), 'constructor');
});
