import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Offline, explicit mapping only. The generic host cannot infer a module's business behavior. */
export function migrateCapabilities(source, mapping = {}) {
  const result = structuredClone(source), changes = [];
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('Configuration must be an object');
  if (source.plugins !== undefined && (!Array.isArray(source.plugins) || source.plugins.length)) throw new Error('Nonempty legacy plugins require manual replacement with skills or standard MCP');
  if (source.extensions !== undefined && !Array.isArray(source.extensions)) throw new Error('Invalid legacy extension registry');
  const old = source.extensions ?? [], ids = new Set(old.map(item => item.id));
  for (const extension of old) {
    if (!Object.hasOwn(mapping.extensions ?? {}, extension.id)) throw new Error('Explicit replacement required for extension: ' + extension.id);
    const replacement = mapping.extensions[extension.id];
    if (!replacement || !Array.isArray(replacement.mcpIds) || !Array.isArray(replacement.skillIds)) throw new Error('Replacement must specify skillIds and mcpIds: ' + extension.id);
    changes.push({ extensionId: extension.id, skillIds: replacement.skillIds, mcpIds: replacement.mcpIds });
  }
  result.mcpServers = structuredClone(mapping.mcpServers ?? source.mcpServers ?? []);
  if (mapping.skills !== undefined) result.skills = structuredClone(mapping.skills);
  if (mapping.execution !== undefined) result.execution = structuredClone(mapping.execution);
  const skillIds = new Set((result.skills ?? []).map(item => item.id));
  const mcpIds = new Set(result.mcpServers.filter(item => item.enabled !== false).map(item => item.id));
  for (const profile of Object.values(result.business?.profiles ?? {})) {
    const skills = [...(profile.skillIds ?? [])], servers = [...(profile.mcpIds ?? [])];
    for (const id of profile.extensionIds ?? []) {
      if (!ids.has(id)) throw new Error('Unregistered legacy extension reference: ' + id);
      const replacement = mapping.extensions[id];
      skills.push(...replacement.skillIds); servers.push(...replacement.mcpIds);
    }
    profile.skillIds = [...new Set(skills)]; profile.mcpIds = [...new Set(servers)];
    for (const id of profile.skillIds) if (!skillIds.has(id)) throw new Error('Unregistered replacement skill: ' + id);
    for (const id of profile.mcpIds) if (!mcpIds.has(id)) throw new Error('Unavailable replacement MCP: ' + id);
    delete profile.extensionIds;
  }
  delete result.extensions; delete result.plugins;
  // Labels are display-only; avoid incorrectly assigning a legacy module label to one of several services.
  if (result.admin?.capabilityLabels) delete result.admin.capabilityLabels.extensions;
  return { config: result, report: { changes, instructionsRequireReview: old.length > 0, writesDatabase: false } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [input, output, mappingFile] = process.argv.slice(2);
  if (!input || !output) throw new Error('Usage: node scripts/migrate-capabilities.mjs input.json output.json [mapping.json]');
  const migrated = migrateCapabilities(JSON.parse(readFileSync(input, 'utf8')), mappingFile ? JSON.parse(readFileSync(mappingFile, 'utf8')) : {});
  writeFileSync(output, JSON.stringify(migrated.config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify(migrated.report, null, 2));
}
