import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createPaginationOrdering } from "../dist/client.js";
import { bindPaginationOrdering } from "../dist/client/pagination/ordering.js";
import { createParserRegistry } from "../dist/client/postgres/parsers.js";
const columns = Object.entries({id:23,priority:21,rank:23,flag:16,name:25,token:2950}).map(([name,type_oid])=>({name,type_oid,typmod:-1,codec:"pg_text"}));
import { createPaginationSubsetSealer } from "../dist/server.js";

const rows = [
  {id:1, priority:2, rank:4, flag:true, name:"𐀀", token:"00000000-0000-0000-0000-000000000001"},
  {id:2, priority:2, rank:4, flag:false, name:"\ue000", token:"00000000-0000-0000-0000-000000000002"},
  {id:3, priority:null, rank:null, flag:null, name:"a", token:null},
  {id:4, priority:1, rank:2, flag:true, name:"ä", token:"00000000-0000-0000-0000-000000000004"},
  {id:5, priority:null, rank:null, flag:false, name:null, token:"00000000-0000-0000-0000-000000000005"},
  {id:6, priority:-1, rank:-2, flag:null, name:"a", token:"00000000-0000-0000-0000-000000000006"},
];
const cases=[];
for(const column of ["priority","rank","flag","name","token"]) {
  for(const direction of ["asc","desc"]) for(const nulls of ["first","last"]) {
    const order=bindPaginationOrdering(createPaginationOrdering([{column,direction,nulls},{column:"id"}]),columns,createParserRegistry(undefined));
    const sorted=[...rows].sort(order.compare);
    for(const boundary of [null, sorted[1],sorted[3],sorted[5]]) {
      const demand=order.createDemand({after:boundary,limit:2});
      let compiled;
      await createPaginationSubsetSealer({sealSubset:async(read)=>{compiled=read;return {};}})(JSON.parse(JSON.stringify(demand)));
      const expected=sorted.filter(row=>boundary===null || order.compare(row,boundary)>0).slice(0,2).map(row=>String(row.id));
      cases.push({label:`${column}-${direction}-nulls-${nulls}-after-${boundary?.id ?? "start"}`,sql:compiled.sql,parameters:compiled.parameters,expected});
    }
  }
}
const path=process.argv[2] ?? fileURLToPath(new URL("../fixtures/pagination-conformance.json",import.meta.url));
await writeFile(path,JSON.stringify({oracle:"@neon/realtime createPaginationOrdering v1",cases},null,2)+"\n");
console.log(`Wrote ${cases.length} PostgreSQL pagination parity cases to ${path}`);
