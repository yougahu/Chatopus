import {afterEach,expect,it,vi} from 'vitest';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,readFileSync,symlinkSync,existsSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadConfig} from '../src/config.js';
import {ScheduledTaskService} from '../src/scheduled-tasks/service.js';
import {Store} from '../src/store.js';
import {PrivateChatAccess} from '../src/private-chat.js';
import {AttachmentService,prepareFileMetadata} from '../src/attachments.js';
import type {Attachment,GroupMessage,WorkerRequest} from '../src/types.js';
const room='qq:900:private:901',clean:Array<()=>unknown>=[];
afterEach(async()=>{vi.restoreAllMocks();for(const close of clean.splice(0).reverse())await close();});
function fixture(fetchFile?:(a:Attachment,room:string,signal:AbortSignal)=>Promise<Buffer>){
 const root=mkdtempSync(join(tmpdir(),'chatopus-files-'));clean.push(()=>rmSync(root,{recursive:true,force:true}));
 const config=loadConfig(root,{stateDir:join(root,'state'),attachments:{retentionDays:7,maxStorageBytes:20*1024**2,minFreeDiskBytes:0}});
 const store=new Store(':memory:');new ScheduledTaskService(store.db);store.privateAccess=new PrivateChatAccess('900',{enabled:true,allowedUserIds:['901','902']});
 const files=new AttachmentService(config,store,fetchFile);clean.push(async()=>{await files.close();store.close();});
 function input(id='1',attachments:Attachment[]=[{kind:'file',name:'notes.txt',bytes:3}]){
  const message=prepareFileMetadata({id:room+':'+id,platform:'qq',roomId:room,messageId:id,authorId:'901',authorName:'Member',text:'read selected file',timestamp:Date.now(),mentions:[],isAdmin:false,isMentioned:false,attachments} satisfies GroupMessage);
  store.ingest(message);return message;
 }
 return {root,config,store,files,input};
}
it('isolates source IDs and immutable same-name uploads by room and message',async()=>{
 const f=fixture(async()=>Buffer.from('abc')),a=f.input(),b=f.input('2');
 expect(a.attachments[0].attachmentId).not.toBe(b.attachments[0].attachmentId);
 const id=a.attachments[0].attachmentId!,download=await f.files.download(room,id);
 expect(download.sha256).toHaveLength(64);expect(download.bytes).toBe(3);
 await expect(f.files.download('qq:900:private:902',id)).rejects.toThrow('attachment_not_found');
 await expect(f.files.refs(room,[id],new Set([b.id]))).rejects.toThrow('attachment_out_of_scope');
 expect(await f.files.refs(room,[id],new Set([a.id]))).toEqual([expect.objectContaining({sourceInputId:a.id,sha256:download.sha256})]);
 chmodSync(download.localFile!,0o600);writeFileSync(download.localFile!,'xyz');await expect(f.files.download(room,id)).rejects.toThrow('attachment_changed');
});
it('rejects unsafe names, oversized metadata, too many files and oversized actual bytes',async()=>{
 let calls=0;const f=fixture(async()=>{calls++;return Buffer.alloc(10*1024**2+1);});
 for(const name of ['../secret','a/b','x\\y']){const m=f.input(name,[{kind:'file',name}]);await expect(f.files.download(room,m.attachments[0].attachmentId!)).rejects.toThrow();}
 const many=f.input('many',Array.from({length:5},()=>({kind:'file' as const,name:'a'})));expect(many.attachments.every(a=>!!a.downloadError)).toBe(true);
 const big=f.input('big',[{kind:'file',name:'a',bytes:10*1024**2+1}]);expect(big.attachments[0].downloadError).toBeTruthy();
 const good=f.input();await expect(f.files.download(room,good.attachments[0].attachmentId!)).rejects.toThrow('file_too_large');expect(calls).toBe(1);
 await expect(f.files.download(room,good.attachments[0].attachmentId!)).rejects.toThrow('file_too_large');expect(calls).toBe(1);
});
it('does not attach late download bytes after revocation and regrant',async()=>{
 let release!:(b:Buffer)=>void;const f=fixture(()=>new Promise(r=>release=r)),m=f.input();
 const job=f.files.download(room,m.attachments[0].attachmentId!);const rejected=expect(job).rejects.toThrow();
 f.store.privateAccess!.apply({enabled:false},[room],()=>{});f.store.privateAccess!.apply({enabled:true,allowedUserIds:['901']},[],()=>{});release(Buffer.from('abc'));await rejected;
 expect(f.store.message(m.id)!.attachments[0].localFile).toBeUndefined();
 expect(JSON.parse(readFileSync(join(f.config.stateDir,'attachments/manifest.json'),'utf8')).every((x:any)=>x.state==='expired')).toBe(true);
});
it('reserves bytes across simultaneous downloads and releases failed reservations',async()=>{
 const releases:Array<(b:Buffer)=>void>=[],f=fixture(()=>new Promise(r=>releases.push(r)));
 const ids=['1','2','3'].map(id=>f.input(id).attachments[0].attachmentId!);
 const first=f.files.download(room,ids[0]),second=f.files.download(room,ids[1]);await expect(f.files.download(room,ids[2])).rejects.toThrow('attachment_storage_full');
 releases.forEach(r=>r(Buffer.from('abc')));await Promise.all([first,second]);
 const third=f.files.download(room,ids[2]);releases.at(-1)!(Buffer.from('abc'));expect((await third).bytes).toBe(3);
});
it('rejects worker directory symlinks before writing outside managed roots',async()=>{
 const f=fixture(),external=join(f.root,'outside'),run=join(f.config.stateDir,'workspaces/run');mkdirSync(external);mkdirSync(run,{recursive:true});symlinkSync(external,join(run,'inputs'));
 await expect(f.files.write(join(run,'inputs/stolen'),Buffer.from('abc'),{roomId:room})).rejects.toThrow('attachment_symlink');expect(existsSync(join(external,'stolen'))).toBe(false);
});
it('protects task references and starts retention only after the last reference releases',async()=>{
 const f=fixture(async()=>Buffer.from('abc')),m=f.input(),a=await f.files.download(room,m.attachments[0].attachmentId!);
 const t=f.store.createThread(m,'read file',true),time=Date.now(),clock=vi.spyOn(Date,'now');
 clock.mockReturnValue(time+20*86400000);await f.files.sweep(true);expect(existsSync(a.localFile!)).toBe(true);
 t.status='idle';f.store.saveThread(t);await f.files.sweep(true);
 clock.mockReturnValue(time+26*86400000);await f.files.download(room,a.attachmentId!);await f.files.sweep(true);expect(existsSync(a.localFile!)).toBe(true);
 clock.mockReturnValue(time+28*86400000);await f.files.sweep(true);expect(existsSync(a.localFile!)).toBe(false);await expect(f.files.download(room,a.attachmentId!)).rejects.toThrow('attachment_expired');
});
it('exposes only selected attachment IDs to the worker and copies verified bytes into its run',async()=>{
 const f=fixture(async()=>Buffer.from('abc')),m=f.input(),other=f.input('2'),thread=f.store.createThread(m,'read',true),workspace=join(f.config.stateDir,'workspaces',thread.id,'run');mkdirSync(workspace,{recursive:true});
 const tool=f.files.tool({thread,workspace,runId:'run',inputs:f.store.inputs(thread.id)} as WorkerRequest);
 await expect(tool.execute({attachmentId:other.attachments[0].attachmentId})).rejects.toThrow('attachment_out_of_scope');
 const result=await tool.execute({attachmentId:m.attachments[0].attachmentId}) as any;
 expect(result.root).toBe('run');expect(readFileSync(join(workspace,result.path),'utf8')).toBe('abc');
 await expect(tool.execute({attachmentId:m.attachments[0].attachmentId,path:'/etc/passwd'})).rejects.toThrow('attachment_out_of_scope');
});
it('refuses untrusted URL origins and private addresses before a request',async()=>{
 const f=fixture();
 for(const url of ['https://127.0.0.1/secret','https://example.com/a','file:///tmp/a','https://qq.com@127.0.0.1/a']){
  const m=f.input(url,[{kind:'file',name:'a',url}]);await expect(f.files.download(room,m.attachments[0].attachmentId!)).rejects.toThrow();
 }
});

it.each([2000,20000])('shares bounded protection scans for 50 files and %i historical deliveries',async count=>{
 const f=fixture(),paths:string[]=[];
 for(let i=0;i<50;i++){const path=join(f.config.stateDir,'attachments','managed-'+i);paths.push(path);await f.files.write(path,Buffer.from('abc'),{roomId:room,artifactId:'artifact-'+i});}
 f.store.transaction(()=>{for(let i=0;i<count;i++)f.store.db.prepare('INSERT INTO outbox VALUES(?,?,?,?,?)').run('old-'+i,room,'sent',1,JSON.stringify({id:'old-'+i,status:'sent',dueAt:1,message:{roomId:room,text:'Archived response'}}));});
 const protect=vi.spyOn(f.files as any,'protectedFiles'),outbox=vi.spyOn(f.store,'outbox');
 await f.files.sweep(true);
 expect(protect).toHaveBeenCalledTimes(2);expect(outbox.mock.calls.every(([status])=>status==='pending'||status==='sending')).toBe(true);
 expect(paths.every(existsSync)).toBe(true);
 const time=Date.now();vi.spyOn(Date,'now').mockReturnValue(time+8*86400000);
 await f.files.sweep(true);expect(paths.some(existsSync)).toBe(false);
 protect.mockClear();await f.files.sweep(true);expect(protect).not.toHaveBeenCalled();
});
it('joins forced sweeps and protects references added between deletion batches',async()=>{
 const f=fixture(),paths:string[]=[];
 for(let i=0;i<33;i++){const path=join(f.config.stateDir,'attachments','batch-'+i);paths.push(path);await f.files.write(path,Buffer.from('abc'),{roomId:room,artifactId:'artifact-'+i});}
 await f.files.sweep(true);const time=Date.now();vi.spyOn(Date,'now').mockReturnValue(time+8*86400000);
 const original=(f.files as any).protectedFiles.bind(f.files);let batches=0;
 vi.spyOn(f.files as any,'protectedFiles').mockImplementation(()=>{
  const ids=original();if(++batches===1)queueMicrotask(()=>f.store.enqueue({roomId:room,text:'Queued attachment',files:[{kind:'file',artifactId:'artifact-32',name:'notes.txt',bytes:3,sha256:'a'.repeat(64),file:paths[32]}]}));return ids;
 });
 const first=f.files.sweep(true);expect(f.files.sweep()).toBe(first);expect(f.files.sweep(true)).toBe(first);await first;
 expect(paths.slice(0,32).some(existsSync)).toBe(false);expect(existsSync(paths[32])).toBe(true);expect(batches).toBe(2);
});
it('rechecks a download lease acquired after sweep candidates were selected',async()=>{
 const f=fixture(async()=>Buffer.from('abc')),m=f.input(),a=await f.files.download(room,m.attachments[0].attachmentId!);
 await f.files.sweep(true);const time=Date.now();vi.spyOn(Date,'now').mockReturnValue(time+8*86400000);
 const sweep=f.files.sweep(true),download=f.files.download(room,a.attachmentId!);
 await sweep;expect(existsSync(a.localFile!)).toBe(true);expect((await download).sha256).toBe(a.sha256);
 await f.files.sweep(true);expect(existsSync(a.localFile!)).toBe(false);
});
it('persists interrupted deletion intent and retries safely after restart',async()=>{
 const f=fixture(),path=join(f.config.stateDir,'attachments','interrupted'),outside=join(f.root,'outside');
 await f.files.write(path,Buffer.from('abc'),{roomId:room});await f.files.sweep(true);
 const time=Date.now();vi.spyOn(Date,'now').mockReturnValue(time+8*86400000);
 writeFileSync(outside,'preserve');rmSync(path);symlinkSync(outside,path);
 await expect(f.files.sweep(true)).rejects.toThrow('attachment_symlink');expect(readFileSync(outside,'utf8')).toBe('preserve');
 expect(JSON.parse(readFileSync(join(f.config.stateDir,'attachments/manifest.json'),'utf8'))[0].state).toBe('deleting');
 rmSync(path);writeFileSync(path,'abc');const restarted=new AttachmentService(f.config,f.store);clean.push(()=>restarted.close());
 await restarted.sweep(true);expect(existsSync(path)).toBe(false);expect(readFileSync(outside,'utf8')).toBe('preserve');
});
