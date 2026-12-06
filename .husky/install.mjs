// Installs the git hooks on `npm install` / `npm ci` in a development checkout.
// Skipped in CI, with HUSKY=0, and when dev dependencies are not installed
// (e.g. `npm ci --omit=dev`), so production installs never fail on it.
if (process.env.CI || process.env.HUSKY === '0' || process.env.NODE_ENV === 'production') {
  process.exit(0);
}
let husky;
try {
  husky = (await import('husky')).default;
} catch {
  process.exit(0);
}
const message = husky();
if (message) console.log(message);
