// French for what the hub answers. Its API stays in English (scripts and other
// tools read it), so the translation happens here, on the text. A message
// without a translation is shown as received; hubMessages.test.ts fails when
// the hub gains one that is missing below.

const FR: Record<string, string> = {
  // Sign-in and account
  'Invalid credentials': 'Identifiant ou mot de passe incorrect',
  'Wrong, expired or already used code. Try the next one.': 'Code faux, expiré ou déjà utilisé. Essayez avec le suivant.',
  'Sign in again': 'Reconnectez-vous',
  'Sign in again with your password': 'Reconnectez-vous avec votre mot de passe',
  'Type your password again to confirm': 'Retapez votre mot de passe pour confirmer',
  'Current password is incorrect': 'Mot de passe actuel incorrect',
  'Admin only': 'Réservé aux administrateurs',
  'Account not found': 'Compte introuvable',
  'Username already taken': "Nom d'utilisateur déjà pris",
  'Username must not contain control characters': "Le nom d'utilisateur contient des caractères interdits",
  'The new password must differ from the current one': "Le nouveau mot de passe doit être différent de l'actuel",
  'The new username must differ from the current one': "Le nouveau nom d'utilisateur doit être différent de l'actuel",
  'Registration is closed. Ask an admin to create your account.': 'Les inscriptions sont fermées. Demandez à un administrateur de créer votre compte.',
  'Two-factor sign-in is already on': 'La double authentification est déjà activée',
  'Two-factor sign-in is already off': 'La double authentification est déjà désactivée',
  'The hub can no longer read the two-factor secret (its encryption key changed). Use a recovery code, then set up two-factor again.':
    'Le hub ne peut plus lire le secret de double authentification (sa clé de chiffrement a changé). Utilisez un code de secours, puis réactivez la double authentification.',
  'Cross-origin request refused. Behind a reverse proxy, set PUBLIC_URL to the address you open.':
    "Requête venue d'une autre adresse, refusée. Derrière un proxy inverse, mettez dans PUBLIC_URL l'adresse que vous ouvrez.",

  // General
  'Internal server error': 'Erreur interne du hub',
  'Too Many Requests': 'Trop de requêtes, réessayez dans une minute',
  'Bad Gateway': 'Le hub ne répond pas (erreur 502 du proxy)',
  'Service Unavailable': 'Service indisponible',
  'Gateway Timeout': 'Le hub met trop de temps à répondre',
  'Not found': 'Introuvable',
  'Invalid id': 'Identifiant invalide',
  'Invalid level': 'Niveau invalide',
  'Invalid gpu parameter': 'Paramètre GPU invalide',
  'CHANGELOG.md not found': 'CHANGELOG.md introuvable',
  'README.md not found': 'README.md introuvable',
  'Token not found': 'Jeton introuvable',
  'body must be an object': 'Le contenu envoyé est invalide',
  'ids must be a non-empty array': 'Aucun élément sélectionné',
  'days must be an integer between 1 and 365': 'Le nombre de jours doit être un entier entre 1 et 365',
  'mode must be "all", "retention", or beforeEpoch must be set': 'Type de purge invalide',

  // Hosts and agents
  'unknown host': 'Hôte inconnu',
  'host not found': 'Hôte introuvable',
  'not an agent host': "Cet hôte n'est pas un agent",
  'cannot modify local host': "L'hôte local ne peut pas être modifié",
  'cannot delete local host': "L'hôte local ne peut pas être supprimé",
  'local host has no token': "L'hôte local n'a pas de jeton",
  'auto_update must be a boolean': 'Réglage de mise à jour automatique invalide',
  'color must be a #rrggbb hex string or null': 'La couleur doit être au format #rrggbb',
  'agent not connected': 'Agent non connecté',
  'this machine refuses updates from the hub (AGENT_HUB_UPDATES=0)': 'Cette machine refuse les mises à jour envoyées par le hub (AGENT_HUB_UPDATES=0)',
  'no recent process snapshot (agent offline or capability disabled)': "Pas de liste récente des processus (agent hors ligne ou fonction désactivée)",
  'no recent process snapshot from this agent (capability disabled or agent offline)': "Pas de liste récente des processus (agent hors ligne ou fonction désactivée)",
  'bundle unavailable on this hub': "Le fichier de l'agent est absent de ce hub",

  // Alert rules
  "condition must be 'above' or 'below'": 'La condition doit être « au-dessus » ou « en dessous »',
  'threshold must be a number': 'Le seuil doit être un nombre',
  'process_match is required for process alerts': 'Le processus à surveiller est requis pour ce type d\'alerte',

  // LLM
  'config must be an object': 'Configuration invalide',
  'rules must be a list': 'Liste de règles invalide',
  'endpoints must be a list': "Liste d'adresses invalide",
  'gpus must be an object': 'Liste de GPU invalide',
  'Ollama manifests dir must be an absolute path without ..': "Le dossier des manifestes Ollama doit être un chemin absolu, sans « .. »",

  // Exports and their test button
  'Unknown exporter': 'Export inconnu',
  'Unknown exporter kind': "Type d'export inconnu",
  'Prometheus is pull-based; scrape /metrics to test.': 'Prometheus vient lire les données lui-même : ouvrez /metrics pour tester.',
  'Telegram webhook needs both token and chatId.': 'Telegram a besoin du jeton et du chatId.',
  'Webhook URL is empty.': "L'URL du webhook est vide.",
  'Webhook test sent and accepted by the remote endpoint.': 'Test envoyé, accepté par le destinataire.',
  'InfluxDB URL is empty.': "L'URL d'InfluxDB est vide.",
  'InfluxDB token is missing.': "Le jeton d'InfluxDB manque.",
  'InfluxDB org and bucket are required.': "L'organisation et le bucket InfluxDB sont requis.",
  'InfluxDB request timed out after 8s. Check URL and reachability.': "InfluxDB n'a pas répondu en 8 s. Vérifiez l'URL et le réseau.",
  'MQTT URL is empty.': "L'URL MQTT est vide.",
  'Connection timed out after 8s. Check broker URL, port, and credentials.': "Pas de connexion en 8 s. Vérifiez l'URL du broker, le port et les identifiants.",
};

/** Subject of the generic messages ("<subject> is required"). */
const SUBJECTS: Record<string, string> = {
  name: 'nom',
  metric: 'mesure',
  condition: 'condition',
  threshold: 'seuil',
  username: "nom d'utilisateur",
  password: 'mot de passe',
  process_match: 'processus à surveiller',
  'Ollama manifests dir': 'dossier des manifestes Ollama',
};
const PARTS: Record<string, string> = {
  match: 'texte à chercher',
  runtime: 'moteur',
  'model flag': 'option du modèle',
  model: 'modèle',
};

function subject(text: string): string {
  const numbered = /^(rule|endpoint) (\d+)(?:: (.+))?$/.exec(text);
  if (!numbered) return SUBJECTS[text] ?? text;
  const [, kind, n, part] = numbered;
  const where = `${kind === 'rule' ? 'règle' : 'adresse'} ${n}`;
  return part ? `${where}, ${PARTS[part] ?? part}` : where;
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** "Nom : obligatoire": a colon spares the agreement in gender. */
const about = (text: string, problem: string) => `${capital(subject(text))} : ${problem}`;

const PATTERNS: [RegExp, (...groups: string[]) => string][] = [
  [/^Too many failed attempts\. Try again in (\d+) min\.$/, (n) => `Trop d'échecs. Réessayez dans ${n} min.`],
  [/^Username must be at (least|most) (\d+) characters$/, (how, n) => `Le nom d'utilisateur doit avoir ${how === 'least' ? 'au moins' : 'au plus'} ${n} caractères`],
  [/^Password must be at (least|most) (\d+) characters$/, (how, n) => `Le mot de passe doit avoir ${how === 'least' ? 'au moins' : 'au plus'} ${n} caractères`],
  [/^(\w+)_enabled must be a boolean$/, (what) => `Réglage ${what.toUpperCase()} invalide`],
  [/^name is required \(max (\d+) characters, no control characters\)$/, (n) => `Nom obligatoire (${n} caractères au plus, sans caractère de contrôle)`],
  [/^Token limit reached \((\d+)\)$/, (n) => `Nombre maximal de jetons atteint (${n})`],
  [/^label (?:required )?\(1-(\d+) chars\)$/, (n) => `Nom de l'hôte obligatoire (${n} caractères au plus)`],
  [/^status must be one of (.+)$/, (list) => `État invalide (possibles : ${list})`],
  [/^metric must be one of (.+)$/, (list) => `Mesure invalide (possibles : ${list})`],
  [/^force-update only supported on systemd\/windows\/macos hosts \(install_mode=(.+)\)$/, (mode) => `Mise à jour forcée possible seulement sous systemd, Windows ou macOS (installation : ${mode})`],
  [/^at most (\d+) (rules|endpoints|GPUs)$/, (n, what) => `Au plus ${n} ${{ rules: 'règles', endpoints: 'adresses' }[what] ?? what}`],
  [/^rule (\d+) is not an object$/, (n) => `Règle ${n} : invalide`],
  [/^(rule \d+: model flag) must look like --model$/, (s) => about(s, 'doit ressembler à --model')],
  [/^(endpoint \d+) is not a URL$/, (s) => about(s, "ce n'est pas une URL")],
  [/^(endpoint \d+) must be http or https$/, (s) => about(s, 'doit commencer par http ou https')],
  [/^(endpoint \d+) must not contain credentials$/, (s) => about(s, "pas d'identifiants dans l'URL")],
  [/^(endpoint \d+) must not have a query or fragment$/, (s) => about(s, 'pas de « ? » ni de « # »')],
  [/^.*\.(\w+) must be a number between 0 and (\d+), or null$/, (key, max) => `Seuil « ${key} » : un nombre entre 0 et ${max}, ou rien`],
  [/^.*: unknown metric "(.+)"$/, (key) => `Mesure inconnue : « ${key} »`],
  [/^invalid GPU key "(.*)"$/, (key) => `GPU inconnu : « ${key} »`],
  [/^(\w+) and (\w+) required$/, (a, b) => `Champs obligatoires : ${subject(a)}, ${subject(b)}`],
  [/^(\w+) required$/, (a) => about(a, 'obligatoire')],
  [/^(.+) is required$/, (s) => about(s, 'obligatoire')],
  [/^(.+) must be a string$/, (s) => about(s, 'doit être du texte')],
  [/^(.+) must be an object$/, (s) => about(s, 'valeur invalide')],
  [/^(.+) is longer than (\d+) characters$/, (s, n) => about(s, `${n} caractères au plus`)],
  [/^(.+) contains control characters$/, (s) => about(s, 'contient des caractères interdits')],
  [/^InfluxDB accepted the test write \(HTTP (\d+)\)\.$/, (code) => `InfluxDB a accepté l'écriture de test (HTTP ${code}).`],
  [/^InfluxDB returned HTTP (\d+): (.*)$/s, (code, detail) => `InfluxDB a répondu HTTP ${code} : ${detail}`],
  [/^InfluxDB request failed: (.*)$/s, (detail) => `Échec de la requête InfluxDB : ${detail}`],
  [/^Connected, but publish failed: (.*)$/s, (detail) => `Connecté, mais la publication a échoué : ${detail}`],
  [/^Connected to (.+) and published a test on (.+)\.$/, (url, topic) => `Connecté à ${url}, test publié sur ${topic}.`],
  [/^MQTT error: (.*)$/s, (detail) => `Erreur MQTT : ${detail}`],
];

export function hubMessage(text: string, lang: string): string {
  if (!lang.startsWith('fr')) return text;
  if (Object.hasOwn(FR, text)) return FR[text];
  for (const [pattern, french] of PATTERNS) {
    const m = pattern.exec(text);
    if (m) return french(...m.slice(1));
  }
  return text;
}
