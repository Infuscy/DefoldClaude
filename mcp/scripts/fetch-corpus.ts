// Download/collect Defold text resources used by the corpus tests into test/corpus/ (gitignored).
// Sources: Defold's editor round-trip project (save_data_project @ tag), defold/examples (CC0) at EXAMPLES_REF,
// the local editor jar's builtins, and a local project (read-only copy of its text files).
// Parts fetched for another tag, examples commit or Defold install are fetched again (test/corpus/sources.json).
// Usage: npx tsx scripts/fetch-corpus.ts [tag=1.14.1] [localProject=$DEFOLD_LOCAL_PROJECT]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { locateDefold } from '../src/env/locate.js';
import { ZipFile } from '../src/env/zip.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const corpus = path.resolve(here, '../test/corpus');
const tag = process.argv[2] ?? '1.14.1';
// defold/examples at a fixed commit (2026-11-13): master also holds examples for features still in beta (text on
// curves needs 1.14.2), which the corpus tests rightly flag against the stable release. Move it with the tag.
const EXAMPLES_REF = 'fe32c0b73964dbc244a07cd8b4fa010df58b00e8';
const localProject = process.argv[3] ?? process.env.DEFOLD_LOCAL_PROJECT ?? '';
const BINARY = /\.(png|jpe?g|gif|webp|ogg|wav|mp3|ttf|otf|glb|gltf|bin|dae|fbx|car|zip|jar|so|dll|exe|a|lib|icns|ico|psd|ktx|basis|xcf|pdf)$/i;

const sourcesFile = path.join(corpus, 'sources.json');
const previousSources = readSources();
const sources: Record<string, string | undefined> = {
  save_data_project: tag,
  examples: EXAMPLES_REF,
  builtins: locateDefold().install?.sha1,
};

/** What each part was fetched from last time; nothing when the file is missing or unreadable (fetch everything). */
function readSources(): Record<string, string | undefined> {
  try {
    return JSON.parse(fs.readFileSync(sourcesFile, 'utf8'));
  } catch {
    return {};
  }
}

/** True when `part` is already there from the same source; a copy from another source is removed. */
function cached(part: string, ...alsoRemove: string[]): boolean {
  const target = path.join(corpus, part);
  if (!fs.existsSync(target)) return false;
  if (previousSources[part] === sources[part]) return true;
  for (const p of [part, ...alsoRemove]) fs.rmSync(path.join(corpus, p), { recursive: true, force: true });
  return false;
}

function save(rel: string, data: Buffer | string): void {
  const dest = path.join(corpus, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, data);
}

async function fetchSaveDataProject(): Promise<void> {
  const base = 'editor/test/resources/save_data_project';
  if (cached('save_data_project')) return console.log('save_data_project: cached');
  const listDir = (dir: string): Array<{ path: string; type: string }> =>
    JSON.parse(execFileSync('gh', ['api', `repos/defold/defold/contents/${dir}?ref=${tag}`, '--jq', '[.[] | {path, type}]'], { encoding: 'utf8' }));
  const stack = [base];
  let n = 0;
  while (stack.length) {
    const dir = stack.pop()!;
    for (const e of listDir(dir)) {
      if (e.type === 'dir') stack.push(e.path);
      else if (!BINARY.test(e.path)) {
        const res = await fetch(`https://raw.githubusercontent.com/defold/defold/${tag}/${e.path}`);
        if (!res.ok) throw new Error(`${e.path}: HTTP ${res.status}`);
        save(path.join('save_data_project', path.relative(base, e.path)), Buffer.from(await res.arrayBuffer()));
        n++;
      }
    }
  }
  console.log(`save_data_project: ${n} files`);
}

async function fetchExamples(): Promise<void> {
  if (cached('examples')) return console.log('examples: cached');
  const zipPath = path.join(corpus, `.examples-${EXAMPLES_REF}.zip`);
  if (!fs.existsSync(zipPath)) {
    console.log('downloading defold/examples (~90 MB)…');
    const res = await fetch(`https://codeload.github.com/defold/examples/zip/${EXAMPLES_REF}`);
    if (!res.ok) throw new Error(`examples: HTTP ${res.status}`);
    fs.mkdirSync(corpus, { recursive: true });
    fs.writeFileSync(zipPath, Buffer.from(await res.arrayBuffer()));
  }
  const zip = await ZipFile.open(zipPath);
  let n = 0;
  try {
    for (const e of zip.list()) {
      if (BINARY.test(e.name)) continue;
      const rel = e.name.split('/').slice(1).join('/'); // strip "examples-master/"
      if (!rel) continue;
      save(path.join('examples', rel), await zip.read(e.name));
      n++;
    }
  } finally {
    zip.close();
  }
  fs.rmSync(zipPath);
  console.log(`examples: ${n} files`);
}

async function collectBuiltins(): Promise<void> {
  if (cached('builtins', 'editor-templates')) return console.log('builtins: cached');
  const { install } = locateDefold();
  if (!install?.jarPath) return console.log('builtins: skipped (no Defold jar)');
  const zip = await ZipFile.open(install.jarPath);
  let n = 0;
  try {
    for (const e of zip.list('builtins/')) {
      if (BINARY.test(e.name)) continue;
      save(e.name, await zip.read(e.name));
      n++;
    }
    for (const e of zip.list('templates/')) {
      save(path.join('editor-templates', path.basename(e.name)), await zip.read(e.name));
    }
  } finally {
    zip.close();
  }
  console.log(`builtins: ${n} files (+ editor templates)`);
}

function collectLocal(): void {
  const target = path.join(corpus, 'local');
  if (!localProject || !fs.existsSync(localProject)) return console.log('local: skipped (no local project given)');
  fs.rmSync(target, { recursive: true, force: true });
  let n = 0;
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['build', '.internal', '.git'].includes(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (!BINARY.test(e.name)) {
        save(path.join('local', path.relative(localProject, p)), fs.readFileSync(p));
        n++;
      }
    }
  };
  walk(localProject);
  console.log(`local: ${n} files from ${localProject}`);
}

await fetchSaveDataProject();
await collectBuiltins();
collectLocal();
await fetchExamples();
fs.writeFileSync(sourcesFile, JSON.stringify(sources, null, 1) + '\n');
