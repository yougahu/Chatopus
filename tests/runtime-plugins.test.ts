import { afterEach, expect, it } from 'vitest';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
const cleanup:string[]=[];
afterEach(async()=>{for(const root of cleanup.splice(0))await rm(root,{recursive:true,force:true});});
it('rejects former external plugin configuration before loading any local code',async()=>{
 const root=await mkdtemp(join(tmpdir(),'chat-no-plugins-'));cleanup.push(root);
 const marker=join(root,'executed');await writeFile(join(root,'plugin.mjs'),`import{writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(marker)},'bad');`);
 await writeFile(join(root,'config.local.json'),JSON.stringify({plugins:[{module:'./plugin.mjs'}]}));
 expect(()=>loadConfig(root)).toThrow(/legacy plugins/);await expect(readFile(marker)).rejects.toMatchObject({code:'ENOENT'});
});
it('rejects former empty plugin configuration so migration cannot silently retain a second extension system',async()=>{
 const root=await mkdtemp(join(tmpdir(),'chat-no-plugins-'));cleanup.push(root);await writeFile(join(root,'config.local.json'),JSON.stringify({plugins:[]}));
 expect(()=>loadConfig(root)).toThrow(/legacy plugins/);
});
