const fs = require('node:fs/promises');
const path = require('node:path');

const defaultIgnore = '.git\nnode_modules\n.env\n.env.*\n!.env.example\n*.log\n.DS_Store\n';
async function exists(file) { try { return (await fs.stat(file)).isFile(); } catch (error) { if (error.code === 'ENOENT') return false; throw error; } }
async function normalizeProjectRoot(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  if (entries.length !== 1 || !entries[0].isDirectory()) return false;
  const temp = `${directory}-wrapper`;
  await fs.rename(directory, temp);
  try { await fs.rename(path.join(temp, entries[0].name), directory); }
  catch (error) { await fs.rename(temp, directory).catch(() => {}); throw error; }
  await fs.rm(temp, { recursive: true, force: true });
  return true;
}
async function prepareProject(directory) {
  const unwrapped = await normalizeProjectRoot(directory);
  const dockerfilePath = path.join(directory, 'Dockerfile');
  const ignorePath = path.join(directory, '.dockerignore');
  const hasDockerfile = await exists(dockerfilePath);
  const hasIgnore = await exists(ignorePath);
  const result = { unwrapped, generatedDockerfile: false, generatedDockerignore: false, status: 'ready', notes: [] };
  if (!hasIgnore) { await fs.writeFile(ignorePath, defaultIgnore, { flag: 'wx', mode: 0o600 }); result.generatedDockerignore = true; }
  if (hasDockerfile) {
    result.status = 'needs_review';
    result.notes.push('Existing Dockerfile preserved. Its startup settings and dependencies need verification during deployment.');
    return result;
  }
  const goModPath = path.join(directory, 'go.mod');
  if (await exists(goModPath)) {
    if ((await fs.stat(goModPath)).size > 1024 * 1024) return { ...result, status: 'needs_information', notes: ['The application configuration is too large to inspect automatically.'] };
    const goMod = await fs.readFile(goModPath, 'utf8');
    if (/\b(?:github\.com\/(?:jackc\/pgx|lib\/pq|go-sql-driver\/mysql)|go\.mongodb\.org\/mongo-driver)\b/i.test(goMod)) return { ...result, status: 'needs_information', notes: ['This application may need an external database. Automatic deployment currently supports only embedded SQLite; this application needs further configuration.'] };
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const goFiles = entries.filter(entry => entry.isFile() && entry.name.endsWith('.go') && !entry.name.endsWith('_test.go'));
    if (goFiles.length > 100) return { ...result, status: 'needs_information', notes: ['Could not determine how to start this Go application.'] };
    let main = false;
    for (const file of goFiles) {
      const filePath = path.join(directory, file.name);
      if ((await fs.stat(filePath)).size > 1024 * 1024) return { ...result, status: 'needs_information', notes: ['Could not determine how to start this Go application.'] };
      const source = await fs.readFile(filePath, 'utf8');
      if (/\bpackage\s+main\b/.test(source) && /\bfunc\s+main\s*\(/.test(source)) main = true;
    }
    if (!main) return { ...result, status: 'needs_information', notes: ['Could not determine how to start this Go application.'] };
    const version = /^go\s+(1\.\d+(?:\.\d+)?)\s*$/m.exec(goMod)?.[1] || '1.24';
    const dockerfile = `FROM golang:${version}-alpine\nWORKDIR /app\nCOPY . .\nRUN go build -o /app/saashup-app .\nENV PORT=8080 HOST=0.0.0.0\nEXPOSE 8080\nCMD ["/app/saashup-app"]\n`;
    await fs.writeFile(dockerfilePath, dockerfile, { flag: 'wx', mode: 0o600 });
    return { ...result, generatedDockerfile: true, status: 'needs_review', notes: ['Detected a Go application. The startup settings and port need verification during deployment.'] };
  }
  const requirementsPath = path.join(directory, 'requirements.txt');
  if (await exists(requirementsPath)) {
    if ((await fs.stat(requirementsPath)).size > 1024 * 1024) return { ...result, status: 'needs_information', notes: ['The application configuration is too large to inspect automatically.'] };
    const requirements = await fs.readFile(requirementsPath, 'utf8');
    if (/^\s*(?:psycopg(?:2)?(?:-binary)?|asyncpg|mysqlclient|pymysql|mysql-connector-python|pymongo|motor)(?:[\s\[=<>!~;]|$)/im.test(requirements)) return { ...result, status: 'needs_information', notes: ['This application may need an external database. Automatic deployment currently supports only embedded SQLite; this application needs further configuration.'] };
    const fastapi = /^\s*fastapi(?:[\s\[=<>!~;]|$)/im.test(requirements) && /^\s*uvicorn(?:[\s\[=<>!~;]|$)/im.test(requirements);
    const flask = /^\s*flask(?:[\s\[=<>!~;]|$)/im.test(requirements);
    let moduleName = '', framework = '';
    for (const candidate of ['app', 'main']) {
      const file = path.join(directory, `${candidate}.py`);
      if (!await exists(file) || (await fs.stat(file)).size > 1024 * 1024) continue;
      const source = await fs.readFile(file, 'utf8');
      if (fastapi && /\bapp\s*=\s*FastAPI\s*\(/.test(source)) { moduleName = candidate; framework = 'fastapi'; break; }
      if (flask && /\bapp\s*=\s*Flask\s*\(/.test(source)) { moduleName = candidate; framework = 'flask'; break; }
    }
    if (!moduleName) return { ...result, status: 'needs_information', notes: ['Could not determine how to start this Python application.'] };
    const command = framework === 'fastapi' ? `["python", "-m", "uvicorn", "${moduleName}:app", "--host", "0.0.0.0", "--port", "8000"]` : `["python", "-m", "flask", "--app", "${moduleName}", "run", "--host", "0.0.0.0", "--port", "8000"]`;
    const dockerfile = `FROM python:3.12-slim\nWORKDIR /app\nCOPY requirements.txt ./\nRUN pip install --no-cache-dir -r requirements.txt\nCOPY . .\nENV PORT=8000\nEXPOSE 8000\nCMD ${command}\n`;
    await fs.writeFile(dockerfilePath, dockerfile, { flag: 'wx', mode: 0o600 });
    return { ...result, generatedDockerfile: true, status: 'needs_review', notes: ['Detected a Python web application. The startup settings and port need verification during deployment.'] };
  }
  const packagePath = path.join(directory, 'package.json');
  if (await exists(packagePath)) {
    const stat = await fs.stat(packagePath);
    if (stat.size > 1024 * 1024) return { ...result, status: 'needs_information', notes: ['The application configuration is too large to inspect automatically.'] };
    let pkg;
    try { pkg = JSON.parse(await fs.readFile(packagePath, 'utf8')); }
    catch { return { ...result, status: 'needs_information', notes: ['The application configuration could not be read.'] }; }
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return { ...result, status: 'needs_information', notes: ['The application configuration could not be read.'] };
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const externalDb = ['pg', 'postgres', 'mysql', 'mysql2', 'mongodb', 'mongoose', 'mariadb', 'tedious', 'oracledb'].filter(name => Object.hasOwn(deps, name));
    if (externalDb.length) return { ...result, status: 'needs_information', notes: ['This application may need an external database. Automatic deployment currently supports only embedded SQLite; this application needs further configuration.'] };
    if (await exists(path.join(directory, 'pnpm-lock.yaml')) || await exists(path.join(directory, 'yarn.lock')) || await exists(path.join(directory, 'bun.lockb')) || await exists(path.join(directory, 'bun.lock'))) return { ...result, status: 'needs_information', notes: ['This project uses a package manager that is not supported by automatic preparation yet.'] };
    if (typeof pkg.scripts?.start !== 'string' || !pkg.scripts.start.trim()) return { ...result, status: 'needs_information', notes: ['Could not determine how to start this application.'] };
    const lock = await exists(path.join(directory, 'package-lock.json'));
    const build = typeof pkg.scripts?.build === 'string' && pkg.scripts.build.trim();
    const dockerfile = `FROM node:24-alpine\nWORKDIR /app\nCOPY package*.json ./\nRUN ${lock ? 'npm ci' : 'npm install'}\nCOPY . .\n${build ? 'RUN npm run build\n' : ''}ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0\nEXPOSE 3000\nCMD ["npm", "start"]\n`;
    await fs.writeFile(dockerfilePath, dockerfile, { flag: 'wx', mode: 0o600 });
    result.generatedDockerfile = true;
    result.status = 'needs_review';
    result.notes.push('Detected a Node.js application. The startup command and port need verification during deployment.');
    return result;
  }
  if (await exists(path.join(directory, 'index.html'))) {
    await fs.writeFile(dockerfilePath, 'FROM nginx:alpine\nCOPY . /usr/share/nginx/html\nEXPOSE 80\n', { flag: 'wx', mode: 0o600 });
    result.generatedDockerfile = true;
    result.status = 'needs_review';
    result.notes.push('Detected a static website. Its contents and port need verification during deployment.');
    return result;
  }
  return { ...result, status: 'needs_information', notes: ['Could not identify how to run this application. More information is needed before deployment.'] };
}
module.exports = { prepareProject };
