import { z } from 'zod';
import type { RouterContextReader, ToolDefinition } from '../types.js';

const argumentsSchema=z.strictObject({
  operation:z.enum(['search','read']),
  id:z.string().min(1).max(300).optional(),
  query:z.string().trim().min(1).max(120).optional(),
  authorId:z.string().min(1).max(120).optional(),
  offset:z.number().int().min(0).max(100000).default(0),
  limit:z.number().int().min(1).max(4).default(3),
  textOffset:z.number().int().min(0).max(2000000).default(0),
});

export function groupMessageSearch(reader:RouterContextReader,assertAccess:()=>void):ToolDefinition {
  let calls=0;
  return {
    name:'group_message_search',
    description:'Search saved messages in this conversation only. search uses a literal contiguous substring and/or exact authorId; read uses a source id from a result to page through the original text. Results contain author and timestamp, but broad search does not load image bytes. The visible history is fixed when this Worker run starts; an empty result does not prove the platform has no older messages.',
    inputSchema:{type:'object',properties:{operation:{type:'string',enum:['search','read']},id:{type:'string'},query:{type:'string'},authorId:{type:'string'},offset:{type:'integer',minimum:0,maximum:100000},limit:{type:'integer',minimum:1,maximum:4},textOffset:{type:'integer',minimum:0,maximum:2000000}},required:['operation'],additionalProperties:false},
    async execute(value,signal){
      signal?.throwIfAborted();assertAccess();
      const args=argumentsSchema.parse(value);
      if(args.operation==='read'&&(!args.id||args.query||args.authorId||args.offset))throw new Error('Read requires only an exact source id and optional textOffset');
      if(args.operation==='search'&&(args.id||args.textOffset||!args.query&&!args.authorId))throw new Error('Search requires a query or authorId');
      if(++calls>12)throw new Error('Group message search budget exhausted');
      const page=await reader({kind:'messages',id:args.operation==='read'?args.id:undefined,query:args.query,authorId:args.authorId,offset:args.offset,limit:args.limit});
      signal?.throwIfAborted();assertAccess();
      if(args.operation==='read'&&page.messages?.some(message=>message.id!==args.id))throw new Error('Source id is not exact');
      const messages=(page.messages??[]).map(message=>{
        const start=args.operation==='read'?args.textOffset:0,end=Math.min(message.text.length,start+1200);
        return {id:message.id,messageId:message.messageId,authorId:message.authorId,authorName:message.authorName,timestamp:message.timestamp,
          text:message.text.slice(start,end),textOffset:start,totalCharacters:message.text.length,
          ...(end<message.text.length?{nextTextOffset:end}:{}),
          attachments:message.attachments.map((attachment,index)=>({kind:attachment.kind,attachmentIndex:index}))};
      });
      return {messages,hasMore:page.hasMore,...(page.nextOffset!==undefined?{nextOffset:page.nextOffset}:{})};
    },
  };
}
