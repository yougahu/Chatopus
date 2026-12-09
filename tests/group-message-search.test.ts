import { afterEach, expect, it } from 'vitest';
import { Store } from '../src/store.js';
import { groupMessageSearch } from '../src/runtime/group-message-search.js';
import type { GroupMessage } from '../src/types.js';

const stores:Store[]=[];
afterEach(()=>{for(const store of stores.splice(0))store.close();});
function message(id:string,roomId:string,text:string,authorId='member'):GroupMessage {
  return {id,platform:'replay',roomId,messageId:id,authorId,authorName:'Member',text,timestamp:1,mentions:[],attachments:[],isMentioned:false,isAdmin:false};
}

it('searches only the captured conversation prefix and pages exact originals',async()=>{
  const store=new Store(':memory:');stores.push(store);
  const first={...message('first','room-a','Target '+ 'x'.repeat(1300),'author-a'),attachments:[{kind:'image' as const,url:'https://example.test/private.png'}]};
  store.ingest(first);store.ingest(message('other-room','room-b','Target secret','author-a'));
  store.ingest(message('second','room-a','Target second','author-b'));
  let allowed=true;
  const tool=groupMessageSearch(store.groupMessageReader('room-a'),()=>{if(!allowed)throw new Error('Access revoked');});
  store.ingest(message('future','room-a','Target future','author-a'));
  const firstPage=await tool.execute({operation:'search',query:'Target',limit:1}) as any;
  expect(firstPage).toMatchObject({messages:[{id:'second',authorId:'author-b'}],hasMore:true,nextOffset:1});
  const secondPage=await tool.execute({operation:'search',query:'Target',limit:1,offset:1}) as any;
  expect(secondPage.messages[0]).toMatchObject({id:'first',authorId:'author-a',attachments:[{kind:'image',attachmentIndex:0}]});
  expect(JSON.stringify(secondPage)).not.toContain('private.png');
  expect((await tool.execute({operation:'search',query:'Target',authorId:'author-a'}) as any).messages.map((m:any)=>m.id)).toEqual(['first']);
  const read=await tool.execute({operation:'read',id:'first'}) as any;
  expect(read.messages[0]).toMatchObject({id:'first',textOffset:0,nextTextOffset:1200,totalCharacters:1307});
  const continuation=await tool.execute({operation:'read',id:'first',textOffset:read.messages[0].nextTextOffset}) as any;
  expect(read.messages[0].text+continuation.messages[0].text).toBe(first.text);
  expect((await tool.execute({operation:'read',id:'other-room'}) as any).messages).toEqual([]);
  expect((await tool.execute({operation:'read',id:'future'}) as any).messages).toEqual([]);
  await expect(tool.execute({operation:'search'})).rejects.toThrow('Search requires');
  await expect(tool.execute({operation:'read',id:'first',query:'Target'})).rejects.toThrow('Read requires');
  allowed=false;
  await expect(tool.execute({operation:'read',id:'first'})).rejects.toThrow('Access revoked');
});

it('caps search calls',async()=>{
  const store=new Store(':memory:');stores.push(store);
  const tool=groupMessageSearch(store.groupMessageReader('room'),()=>{});
  for(let i=0;i<12;i++)await tool.execute({operation:'search',query:'absent'});
  await expect(tool.execute({operation:'search',query:'absent'})).rejects.toThrow('budget exhausted');
});
