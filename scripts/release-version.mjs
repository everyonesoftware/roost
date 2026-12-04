import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

try {
  if (realpathSync(git('rev-parse', '--show-toplevel')) !== root) throw new Error('Build must use the Roost repository root');
  if (git('rev-parse', '--is-shallow-repository') !== 'false') throw new Error('Release version requires full Git history');
  const head = git('rev-parse', 'HEAD');
  if (process.argv[2] !== head) throw new Error('Checkout does not match the expected source commit');
  const count = git('rev-list', '--count', head);
  if (!/^[1-9]\d*$/.test(count)) throw new Error('Invalid Git commit count');
  console.log(`0.1.${count}`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
