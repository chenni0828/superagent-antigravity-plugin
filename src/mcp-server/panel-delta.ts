import { createHash, randomUUID } from "node:crypto";
import type { DashboardSnapshot } from "./context.js";

interface Revision {
  scope: string;
  flows: Map<string,string>;
  tickets: Map<string,string>;
  fields: Map<string,string>;
}
const fingerprint = (item: unknown) => createHash("sha256").update(JSON.stringify(item)).digest("base64url");

// Each client owns its cursor. Eviction or a server restart simply returns a fresh snapshot.
export class PanelRevisions {
  private cache = new Map<string,Revision>();

  encode(scope: string, previous: string | undefined, data: DashboardSnapshot) {
    const old = previous ? this.cache.get(previous) : undefined;
    const {workflows,tickets,...fields} = data;
    const group = <T extends {id:string}>(rows:T[], prior?: Map<string,string>) => {
      const hashes=new Map<string,string>();
      const updates:T[]=[];
      for(const row of rows){
        const hash=fingerprint(row);hashes.set(row.id,hash);
        if(prior?.get(row.id)!==hash)updates.push(row);
      }
      const removed=prior ? [...prior.keys()].filter(id=>!hashes.has(id)) : [];
      return {hashes,updates,removed};
    };
    const current=old?.scope === scope ? old : undefined;
    const flow=group(workflows,current?.flows),ticket=group(tickets,current?.tickets);
    const changes: Record<string,unknown> = {};
    const hashes=new Map<string,string>();
    for(const [name,value] of Object.entries(fields)){
      const hash=fingerprint(value);hashes.set(name,hash);
      if(current?.fields.get(name)!==hash)changes[name]=value;
    }
    const revision=randomUUID();
    if(this.cache.size>=64)this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(revision,{scope,flows:flow.hashes,tickets:ticket.hashes,fields:hashes});
    if(!current)return {...data,revision};
    return {revision,delta:{fields:changes,
      flows:{updated:flow.updates,removed:flow.removed},
      tickets:{updated:ticket.updates,removed:ticket.removed},
    }};
  }
}
