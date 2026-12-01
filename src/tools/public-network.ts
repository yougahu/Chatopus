import { lookup } from 'node:dns/promises';
import type { LookupFunction } from 'node:net';
import ipaddr from 'ipaddr.js';
import { Agent } from 'undici';

export interface PublicDnsConfig { mode: 'system' | 'doh-json'; endpoint?: string }
export type PublicResolve = (hostname: string, options: { all: true; verbatim: true }) => Promise<{ address: string; family: number }[]>;

export function validatePublicDns(config?: PublicDnsConfig): void {
  if(config===undefined)return;
  if(!config||!['system','doh-json'].includes(config.mode))throw new Error('Invalid public DNS mode');
  if(config.mode==='system'){if(config.endpoint!==undefined)throw new Error('System DNS does not accept an endpoint');return;}
  if(typeof config.endpoint!=='string')throw new Error('DNS-over-HTTPS JSON requires an explicit endpoint');
  const url=publicWebUrl(config.endpoint),host=url.hostname.replace(/^\[|\]$/g,'');
  // A public IP literal avoids depending on the system resolver we are replacing.
  if(!ipaddr.isValid(host)||url.search||url.hash)throw new Error('DNS-over-HTTPS endpoint must use a public IP literal without query or fragment');
}

/** Explicit DNS selection; all returned addresses still pass resolvePublicHost's policy. */
export function publicResolver(config?: PublicDnsConfig): PublicResolve {
  validatePublicDns(config);if(!config||config.mode==='system')return lookup;
  const cache=new Map<string,{expires:number;value:Promise<{address:string;family:number}[]>}>();
  return async hostname=>{
    const existing=cache.get(hostname);if(existing&&existing.expires>Date.now())return existing.value;
    const value=(async()=>{
      const pages=await Promise.all(([1,28] as const).map(async type=>{
        const url=new URL(config.endpoint!);url.searchParams.set('name',hostname);url.searchParams.set('type',String(type));
        const response=await fetch(url,{headers:{accept:'application/dns-json'},redirect:'error',signal:AbortSignal.timeout(10000)});
        if(!response.ok)throw new Error(`DNS-over-HTTPS JSON returned HTTP ${response.status}`);
        const reader=response.body?.getReader();if(!reader)throw new Error('DNS-over-HTTPS returned no response body');
        const chunks:Uint8Array[]=[];let bytes=0;
        try{for(;;){const next=await reader.read();if(next.done)break;bytes+=next.value.byteLength;if(bytes>64000)throw new Error('DNS-over-HTTPS response exceeds limit');chunks.push(next.value);}}
        finally{await reader.cancel().catch(()=>{});}
        const payload=JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if(!payload||typeof payload!=='object')throw new Error('Invalid DNS-over-HTTPS response');
        if(payload.Status!==0)throw new Error(`DNS-over-HTTPS lookup failed with DNS status ${String(payload.Status)}`);
        if(payload.Answer!==undefined&&!Array.isArray(payload.Answer))throw new Error('Invalid DNS-over-HTTPS answer');
        return (payload.Answer??[]).filter((answer:any)=>answer.type===1||answer.type===28).map((answer:any)=>{
          if(typeof answer.data!=='string'||!ipaddr.isValid(answer.data)||!isPublicAddress(answer.data))throw new Error('DNS-over-HTTPS resolved to a local, private or reserved network destination');
          const family=ipaddr.parse(answer.data).kind()==='ipv4'?4:6;
          if(family!==(answer.type===1?4:6))throw new Error('DNS-over-HTTPS address family mismatch');
          return {address:answer.data,family};
        });
      }));
      return [...new Map(pages.flat().map(answer=>[answer.address,answer])).values()];
    })();
    if(cache.size>=500)cache.clear();cache.set(hostname,{expires:Date.now()+30000,value});
    try{return await value;}catch(error){cache.delete(hostname);throw error;}
  };
}

/** Only globally routable unicast addresses may receive model-controlled web traffic. */
export function isPublicAddress(address: string): boolean {
  try {
    const parsed = ipaddr.process(address);
    if (parsed.range() !== 'unicast') return false;
    if (parsed.kind() === 'ipv6') {
      const v6 = parsed as ipaddr.IPv6;
      return v6.match(ipaddr.parseCIDR('2000::/3'))
        && !['2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20'].some(cidr => v6.match(ipaddr.parseCIDR(cidr)));
    }
    return true;
  } catch { return false; }
}

export function publicWebUrl(raw: string, allowHttp = false): URL {
  const url = new URL(raw), host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!(url.protocol === 'https:' || allowHttp && url.protocol === 'http:') || url.username || url.password || url.port) {
    throw new Error('Use a public web URL without credentials or custom ports');
  }
  if (!host || host === 'localhost' || /\.(?:localhost|local|internal|lan|home|onion)$/.test(host)
    || (!host.includes('.') && !host.includes(':')) || ipaddr.isValid(host) && !isPublicAddress(host)) {
    throw new Error('Local, private and reserved network destinations are unavailable');
  }
  return url;
}

/** Check every answer, then connect to a checked address without resolving it again. */
export async function resolvePublicHost(hostname: string, resolve:PublicResolve = lookup) {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  publicWebUrl('https://' + (host.includes(':') ? '[' + host + ']' : host));
  const answers = ipaddr.isValid(host)
    ? [{ address: host, family: ipaddr.parse(host).kind() === 'ipv4' ? 4 : 6 }]
    : await resolve(host, { all: true, verbatim: true });
  if (!answers.length || answers.some(answer => !isPublicAddress(answer.address))) {
    throw new Error('DNS resolved to a local, private or reserved network destination');
  }
  return answers;
}

export function createPublicLookup(resolve:PublicResolve=lookup):LookupFunction{return (hostname, options, callback) => {
  void resolvePublicHost(hostname,resolve).then(answers => {
    const selected = answers.filter(answer => !options.family || answer.family === Number(options.family));
    if (!selected.length) throw new Error('No public address for the requested address family');
    if (options.all) callback(null, selected);
    else callback(null, selected[0].address, selected[0].family);
  }).catch(error => callback(error as NodeJS.ErrnoException, ''));
};}
export const publicLookup: LookupFunction = createPublicLookup();

export class PublicWebAccess {
  private readonly agent = new Agent({ connect: { lookup: publicLookup, timeout: 15_000 } });
  fetch(raw: string, signal?: AbortSignal, redirect:RequestRedirect='error') {
    const url = publicWebUrl(raw);
    const options: RequestInit & { dispatcher: Agent } = { dispatcher: this.agent, redirect,
      signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]) };
    return fetch(url, options);
  }
  async close() { await this.agent.destroy(); }
}
