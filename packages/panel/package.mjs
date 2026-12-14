// Builds the release panel and packages it as an installable .ccx (a zip with manifest.json at its root).
//   npm run package      → dist/Flatter-<version>.ccx, and the same file as dist/Flatter.ccx
//   npm run package -- --prerelease   → only dist/Flatter-<version>.ccx, for a GitHub pre-release: the README keeps naming
//                          the main release, and Flatter.ccx (the README's "latest" link) is not touched.
// Upload both to the GitHub release: Flatter.ccx gives the README one download link that always gets the newest version
// (https://github.com/nyannurs/flatter/releases/latest/download/Flatter.ccx).
// Install by double-clicking the .ccx (Creative Cloud asks to confirm), or with Adobe's installer:
//   "/Library/Application Support/Adobe/Adobe Desktop Common/RemoteComponents/UPI/UnifiedPluginInstallerAgent/UnifiedPluginInstallerAgent.app/Contents/MacOS/UnifiedPluginInstallerAgent" --install dist/Flatter-<version>.ccx
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const plugin = resolve(root, 'packages/panel/plugin');
const stage = resolve(root, 'dist/ccx-stage');
const manifest = JSON.parse(readFileSync(resolve(plugin, 'manifest.json'), 'utf8'));
const out = resolve(root, `dist/Flatter-${manifest.version}.ccx`);
// A release is never overwritten: a new build needs a new version (Creative Cloud and the Marketplace key on it).
if (existsSync(out) && !process.argv.includes('--force')) {
  console.error(`dist/Flatter-${manifest.version}.ccx exists already. Bump "version" in packages/panel/plugin/manifest.json (or pass --force).`);
  process.exit(1);
}

const prerelease = process.argv.includes('--prerelease');
// The README's version line is typed by hand: a release whose README still names the old version is refused.
if (!prerelease && !readFileSync(resolve(root, 'README.md'), 'utf8').includes(`Version ${manifest.version} `)) {
  console.error(`README.md does not say "Version ${manifest.version}": update its version line first.`);
  process.exit(1);
}

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
for (const f of ['manifest.json', 'index.html', 'icons']) cpSync(resolve(plugin, f), resolve(stage, f), { recursive: true });
// Flatter's own licence (PolyForm Shield 1.0.0) and the licences of the bundled hyphenation library and patterns travel
// with every copy.
cpSync(resolve(root, 'LICENSE.md'), resolve(stage, 'LICENSE.md'));
cpSync(resolve(root, 'packages/panel/licenses/THIRD-PARTY-LICENSES.txt'), resolve(stage, 'THIRD-PARTY-LICENSES.txt'));
// Release bundle: no dev command channel.
execFileSync(process.execPath, [resolve(root, 'packages/panel/build.mjs'), '--out', resolve(stage, 'index.js')], { stdio: 'inherit' });
rmSync(out, { force: true });
execFileSync('zip', ['-r', '-X', '-q', out, '.'], { cwd: stage, stdio: 'inherit' });
if (prerelease) {
  console.log(`packaged ${out} (pre-release: dist/Flatter.ccx left as it is)`);
} else {
  cpSync(out, resolve(root, 'dist/Flatter.ccx'));
  console.log(`packaged ${out} (and dist/Flatter.ccx)`);
}
