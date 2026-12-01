import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';

export interface SkillSpec { id: string; path: string; description?: string; version?: string }
export function skillDescription(skill: SkillSpec, root: string): string | undefined {
  if (skill.description !== undefined) return skill.description;
  const source = readFileSync(join(resolve(root, skill.path), 'SKILL.md'), 'utf8').slice(0, 32_000);
  const frontmatter = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  if (!frontmatter) return;
  const value = parseYaml(frontmatter, { maxAliasCount: 0 }) as unknown;
  if (value && typeof value === 'object' && typeof (value as Record<string, unknown>).description === 'string') return String((value as Record<string, unknown>).description).slice(0, 1000);
}
export function codeDirectoryRevision(directory: string): string {
  const hash = createHash('sha256'); let files = 0, bytes = 0;
  const walk = (path: string, relative: string) => {
    if (lstatSync(path).isSymbolicLink()) throw new Error('Executable dependency roots must not contain symlinks');
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.') || ['node_modules', '__pycache__', 'data', 'knowledge', 'glossary', 'cache'].includes(entry.name)) continue;
      const file = join(path, entry.name), name = join(relative, entry.name);
      if (entry.isSymbolicLink()) throw new Error('Executable dependencies must not be symlinks');
      if (entry.isDirectory()) walk(file, name);
      else if (entry.isFile()) {
        if (++files > 2000 || (bytes += lstatSync(file).size) > 64 * 1024 * 1024) throw new Error('Executable dependencies exceed revision limits');
        hash.update(name + '\0').update(readFileSync(file)).update('\0');
      }
    }
  };
  walk(directory, ''); return hash.digest('hex');
}
/** Code identity excludes mutable knowledge/data and does not crawl a large dataset on every run. */
export function skillCodeRevision(skill: SkillSpec, root: string): string {
  const directory = resolve(root, skill.path), hash = createHash('sha256');
  let files = 0, bytes = 0;
  const include = (relative: string) => {
    const file = join(directory, relative), stat = lstatSync(file);
    if (stat.isSymbolicLink()) throw new Error(`Skill code must not be a symlink: ${skill.id}/${relative}`);
    if (!stat.isFile()) throw new Error('Skill code must be a regular file');
    if (++files > 2000 || (bytes += stat.size) > 64 * 1024 * 1024) throw new Error('Skill executable code exceeds revision limits');
    hash.update(relative + '\0').update(readFileSync(file)).update('\0');
  };
  include('SKILL.md');
  for (const name of ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'requirements.txt', 'pyproject.toml', 'uv.lock']) if (existsSync(join(directory, name))) include(name);
  const walk = (relative: string) => {
    for (const entry of readdirSync(join(directory, relative), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.') || ['node_modules', '__pycache__', 'data', 'knowledge', 'glossary', 'cache'].includes(entry.name)) continue;
      const name = join(relative, entry.name);
      if (entry.isDirectory()) walk(name); else if (entry.isFile() || entry.isSymbolicLink()) include(name);
    }
  };
  for (const folder of ['scripts', 'src', 'lib', 'references']) if (existsSync(join(directory, folder))) {
    if (lstatSync(join(directory, folder)).isSymbolicLink()) throw new Error('Skill executable directory must not be a symlink'); walk(folder);
  }
  return hash.update(skill.version ?? '').digest('hex');
}
