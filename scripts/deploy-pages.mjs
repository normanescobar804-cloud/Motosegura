import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const rootDir = process.cwd();
const distDir = join(rootDir, 'dist');

function run(cmd, args, options = {}) {
  execFileSync(cmd, args, {
    stdio: 'inherit',
    ...options,
  });
}

function getRepoBasePath() {
  if (process.env.VITE_BASE_PATH) {
    return process.env.VITE_BASE_PATH;
  }
  try {
    const remoteUrl = execFileSync('git', ['remote', 'get-url', 'origin'], {
      encoding: 'utf8',
    }).trim();
    const match = remoteUrl.match(/\/([^/]+?)(?:\.git)?$/);
    if (match && match[1]) {
      return `/${match[1]}/`;
    }
  } catch {
    // Fallback to default repository name
  }
  return '/moto-mandados/';
}

function getOriginUrl() {
  return execFileSync('git', ['remote', 'get-url', 'origin'], {
    encoding: 'utf8',
  }).trim();
}

const originUrl = getOriginUrl();
const basePath = getRepoBasePath();
const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';

console.log(`==> Compilando PWA para GitHub Pages con base ${basePath}...`);
run(npxCmd, ['vite', 'build'], {
  cwd: rootDir,
  env: { ...process.env, VITE_BASE_PATH: basePath },
});

copyFileSync(join(distDir, 'index.html'), join(distDir, '404.html'));
writeFileSync(join(distDir, '.nojekyll'), '');

console.log('==> Publicando compilado en rama gh-pages...');
if (existsSync(join(distDir, '.git'))) {
  rmSync(join(distDir, '.git'), { recursive: true, force: true });
}

run('git', ['init', '-b', 'gh-pages'], { cwd: distDir });
run('git', ['add', '-A'], { cwd: distDir });
run(
  'git',
  ['commit', '-m', `Deploy Moto Mandados Pages (${new Date().toISOString()})`],
  { cwd: distDir }
);
run('git', ['push', '--force', originUrl, 'gh-pages'], { cwd: distDir });

rmSync(join(distDir, '.git'), { recursive: true, force: true });

console.log('==> Restaurando dist/ con base "/" para Firebase Hosting...');
run(npxCmd, ['vite', 'build'], {
  cwd: rootDir,
  env: { ...process.env, VITE_BASE_PATH: '/' },
});

console.log('Listo: sitio actualizado en gh-pages y dist/ listo para Firebase.');
