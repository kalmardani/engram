// Fake secrets for the redaction tests. They are assembled from pieces at run
// time, so that no complete key shape sits in the repository for scanners to
// flag. None of them is a real credential.
const j = (...p) => p.join('');

export const SECRETS = {
  dbPassword: j('Sup3r', 'S3cret'),
  github: j('gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0', 'K1l2M3n4O5p6Q7r8'),
  stripe: j('sk', '_live_', '51HxQ2eZvKYlo2C8bQ9mN7pR'),
  session: j('correct-horse', '-battery-staple'),
  sshBody: j('b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAE', 'bm9uZQ'),
  aws: j('AK', 'IA', 'ZQ3XWJ7KD2PLM9VB'),
  jwt: j('eyJhbGciOiJIUzI1NiJ9', '.', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', '.', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'),
  openai: j('sk', '-proj-', 'Zx8Qw2Er4Ty6Ui8Op0As2Df4'),
  anthropic: j('sk', '-ant-api03-', 'Qw2Er4Ty6Ui8Op0As2Df4Gh6'),
  slack: j('xo', 'xb-', '123456789012-abcdefghijkl'),
  google: j('AI', 'za', 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q'),
  npm: j('npm', '_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'),
};

const PEM = [j('-----BEGIN OPENSSH ', 'PRIVATE KEY-----'), SECRETS.sshBody, 'QyNTUxOQAAACDx7Qm9f4kQ2v8yH3n6p1sK0wR5tZ7uV9xYc2bA4dE6fAAAAJgAAAAA', j('-----END OPENSSH ', 'PRIVATE KEY-----')].join('\n');

export function secretsEvent(cwd = '.') {
  const env = [
    '# local settings',
    `DATABASE_URL=postgres://app:${SECRETS.dbPassword}@db.internal:5432/app`,
    `STRIPE_SECRET_KEY=${SECRETS.stripe}`,
    `SESSION_SECRET=${SECRETS.session}`,
    'DEBUG=true',
    'PORT=3000',
  ].join('\n');
  const stdout = [
    env,
    PEM,
    `origin https://deploy:${SECRETS.github}@github.com/acme/app.git (fetch)`,
    `export AWS_ACCESS_KEY_ID=${SECRETS.aws}`,
    `curl -H "Authorization: Bearer ${SECRETS.jwt}" https://api.acme.test`,
    `keys ${SECRETS.openai} ${SECRETS.anthropic} ${SECRETS.slack} ${SECRETS.google} ${SECRETS.npm}`,
  ].join('\n');
  return {
    hook_event_name: 'PostToolUse',
    session_id: 'sess-secrets',
    cwd,
    tool_name: 'Bash',
    tool_input: { command: 'cat .env && cat ~/.ssh/id_ed25519 && git remote -v', env: { api_key: 'plain-value-under-secret-key' } },
    tool_response: { stdout, stderr: '', interrupted: false, isImage: false },
  };
}

/** Strings that must never appear anywhere after redaction. */
export const MUST_NOT_APPEAR = [...Object.values(SECRETS), 'plain-value-under-secret-key'];
