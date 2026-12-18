// Local, post-response audit. Never import this into the request path.
// Node 24, no provider calls. Offsets count UTF-8 bytes from zero.
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, statSync, openSync, readSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

type Row = Record<string,any>
const sha = (b:Buffer) => createHash('sha256').update(b).digest('hex')
const bytes = (v:any) => Buffer.from(JSON.stringify(v))
const ttl=48*3600_000
function prefix(a:Buffer,b:Buffer) {
  let n=0
  const end=Math.min(a.length,b.length)
  while(n+4096<=end && a.subarray(n,n+4096).equals(b.subarray(n,n+4096))) n+=4096
  while(n<end && a[n]===b[n]) n++
  return n
}

// Locate a byte in JSON.stringify output, including when a multibyte
// character or an escape crosses the common prefix. Never count JS units.
function locate(value:any, at:number, path='$'):Row {
  if(value && typeof value==='object' && at>0) {
    const array=Array.isArray(value)
    let offset=1
    for(const key of Object.keys(value)){
      const start=offset+(array?0:bytes(key).length+1)
      const end=start+bytes(value[key]).length
      if(at<end){
        const child=path+(array?'['+key+']':'.'+key)
        if(at<start)return {path:child,key:true}
        return locate(value[key],at-start,child)
      }
      offset=end+1
    }
  }
  return {path,byte:at}
}
function side(raw:Buffer,at:number,value:any):Row {
  const pos=locate(value,at)
  const index=/^\$\.input\[(\d+)\]/.exec(pos.path)?.[1]
  const item=index===undefined?undefined:value.input[index]
  const window=raw.subarray(Math.max(0,at-160),at+160).toString()
  // The debugger is local and private. Never copy known credential fields,
  // long opaque payloads or binary media into the diagnostic excerpts.
  const hide=/authorization|api[_-]?key|bearer |password|token["' ]*[:=]|secret|private key|sk-[\w-]{8}|[a-z0-9+/_=-]{80}/i.test(window+pos.path)
  return {...pos,role:item?.role,type:item?.type,
    ...(hide?{redacted:true}:{before:raw.subarray(Math.max(0,at-56),at).toString(),
      next:raw.subarray(at,at+80).toString(),hex:raw.subarray(at,at+4).toString('hex')})}
}
function projected(x:Row){
  // Shadow only. Do not elevate project text or reorder arbitrary messages.
  const [org,dev,project,context,...rest]=x.input??[]
  if(org?.role!=='user'||dev?.role!=='developer'||project?.role!=='user'||context?.role!=='user'||
    !project.content?.[0]?.text?.startsWith('<system-reminder>\n## Правила текущего проекта\n')||
    !context.content?.[0]?.text?.startsWith('<system-reminder>\n## Контекст сессии\n'))return
  return bytes({...x,input:[org,project,dev,context,...rest]})
}
export function diff(a:Buffer,b:Buffer) {
  const n=prefix(a,b)
  if(n===a.length&&n===b.length)return {wirePrefixBytes:n,equal:true}
  const x=JSON.parse(a.toString()),y=JSON.parse(b.toString())
  if(!bytes(x).equals(a)||!bytes(y).equals(b))return {wirePrefixBytes:n,unmapped:true}
  const fields:Row=Object.create(null)
  for(const k of new Set([...Object.keys(x),...Object.keys(y)])){
    if(!(k in x)||!(k in y)){fields[k]={missing:k in x?'new':'old'};continue}
    const left=bytes(x[k]),right=bytes(y[k])
    if(left.equals(right))continue
    const i=prefix(left,right)
    fields[k]={prefix:i,oldBytes:left.length,newBytes:right.length,
      old:side(a,startOf(x,k)+i,x),new:side(b,startOf(y,k)+i,y)}
  }
  const p=projected(x),q=projected(y)
  // Compare route ingredients separately. Equal tools do not establish
  // eligibility, shared capacity, or provider-side cache affinity.
  const effort=(v:Row)=>typeof v.reasoning?.effort==='string'?v.reasoning.effort:null
  const routing={oldEffort:effort(x),newEffort:effort(y),
    changed:['model','tools','tool_choice','reasoning','prompt_cache_key'].filter(k=>fields[k])}
  const input=fields.input
  const change=!input?'unchanged':input.prefix===input.oldBytes-1 && y.input.length>x.input.length?'append':
    input.prefix===input.newBytes-1 && x.input.length>y.input.length?'truncate':'rewrite'
  return {change,routing,wirePrefixBytes:n,old:side(a,n,x),new:side(b,n,y),fields,
    shadowProjectFirstBytes:p&&q?prefix(p,q):undefined}
}
function startOf(obj:Row,k:string){
  let i=1
  for(const key of Object.keys(obj)){
    i+=bytes(key).length+1
    if(key===k)return i
    i+=bytes(obj[key]).length+1
  }
  throw Error('missing field')
}
function capture(root:string,snap:Row){
  if(!snap?.sha256)return
  const files=[]
  if(/^proxy-[\w-]+$/.test(snap.file)) files.push(join(root,'proxy-body-dumps',snap.file+'.json'))
  if(/^[a-f0-9]{64}$/.test(snap.active))files.push(join(root,'codex-active-bytes',snap.active))
  for(const file of files)try{
    const b=readFileSync(file)
    if(sha(b)===snap.sha256)return b
  }catch{}
}
export function result(row:Row){
  const read=row.cacheCounter==='reported'?row.cachedIn:null
  return !Number.isSafeInteger(read)||read<0?'unknown':read>0?'hit':row.freshIn>0?'miss':'unknown'
}
function observe(db:DatabaseSync,root:string,id:string,r:Row){
  const cache=r.cache??{},sid=r.sessionId,at=Date.parse(r.at)
  const snap=cache.snapshot,hash=r.requestSha256??snap?.sha256
  const traces=r.inventory?.traces??[],winner=r.placement?.winner
  const candidates:Row[]=[]
  if(cache.phase!=='first'&&sid){
    const prev=db.prepare('SELECT hash FROM turns WHERE sid=? AND at<=? AND confirmed=1 ORDER BY at DESC,rowid DESC LIMIT 1').get(sid,at)
    if(prev)candidates.push({sha256:prev.hash,source:'previous',match:cache.match})
  }
  if(winner)candidates.push({...winner,source:'winner',match:r.placement.neighbour})
  for(const t of traces)if(t.sha256!==winner?.sha256)candidates.push({...t,source:'inventory'})
  const current=capture(root,{...snap,sha256:hash})
  let route
  if(current)try{
    const body=JSON.parse(current.toString())
    route={key:body.prompt_cache_key,effort:body.reasoning?.effort,toolCount:body.tools?.length}
  }catch{}
  const comparisons=candidates.map(t=>{
    const ref=db.prepare('SELECT sid,snapshot FROM turns WHERE hash=? AND at<=? ORDER BY at DESC LIMIT 1').get(t.sha256??'',at)
    const old=ref?.snapshot&&capture(root,JSON.parse(String(ref.snapshot)))
    const meta={source:t.source,sid:ref?.sid??t.id,sha256:t.sha256,ageMs:t.ageMs,match:t.match}
    if(!current||!old)return {...meta,missing:!current?'current':'reference'}
    try{
      const detail=diff(old,current)
      // Ledger continuations can race. Don't attribute a diff to a stale
      // previous row when the live proxy measured another boundary.
      if(t.source==='previous'&&(!t.match||detail.wirePrefixBytes!==t.match.wirePrefixBytes||
          old.length!==t.match.oldWireBytes))return {...meta,missing:'unconfirmed reference'}
      return {...meta,detail}
    }catch{return {...meta,missing:'invalid capture'}}
  })
  const data={id,at:r.at,sessionId:sid,model:r.model,role:r.role,phase:cache.phase,hash,
    outcome:result(r),provider:r.provider,cacheCounter:r.cacheCounter,freshIn:r.freshIn,
    cachedIn:r.cacheCounter==='reported'?r.cachedIn:null,cacheWriteTokens:r.cacheWriteTokens??null,
    capture:!!current,route,match:cache.match,forecast:r.forecast,placement:r.placement,comparisons}
  db.prepare('INSERT INTO turns VALUES(?,?,?,?,?,?,?,?)').run(id,at,sid??null,hash??null,
    JSON.stringify(snap??null),Number(!!hash&&(r.cachedIn+r.freshIn)>0),data.outcome,JSON.stringify(data))
}
export function scan(root:string,now=Date.now()){
  const dir=join(root,'codex-byte-watch')
  mkdirSync(dir,{recursive:true,mode:0o700})
  const db=new DatabaseSync(join(dir,'audit.sqlite'))
  try{
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA secure_delete=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS turns(id TEXT PRIMARY KEY,at INTEGER,sid TEXT,hash TEXT,snapshot TEXT,confirmed INTEGER,outcome TEXT,data TEXT);
      CREATE INDEX IF NOT EXISTS time_index ON turns(at);
      CREATE INDEX IF NOT EXISTS session_index ON turns(sid,at);
      CREATE INDEX IF NOT EXISTS hash_index ON turns(hash);
      CREATE TABLE IF NOT EXISTS cursors(name TEXT PRIMARY KEY,pos INTEGER);`)
    db.exec('BEGIN IMMEDIATE')
    db.prepare('DELETE FROM turns WHERE at<?').run(now-ttl)
    const ledger=join(root,'codex-usage'), rows:Row[]=[]
    for(const file of readdirSync(ledger).filter(f=>/^codex-usage-[\w-]+\.jsonl$/.test(f))){
      const path=join(ledger,file),stat=statSync(path)
      if(stat.mtimeMs<now-ttl)continue
      const key=file+':'+stat.ino
      let pos=Number(db.prepare('SELECT pos FROM cursors WHERE name=?').get(key)?.pos??0)
      if(pos>stat.size)pos=0
      if(pos===stat.size)continue
      const buf=Buffer.alloc(stat.size-pos),fd=openSync(path,'r')
      let size
      try{size=readSync(fd,buf,0,buf.length,pos)}finally{closeSync(fd)}
      let i=0,end
      // Offset, not request digest, identifies a dispatch. Retried identical
      // bodies are distinct. A partial last line waits for the next tick.
      while((end=buf.indexOf(10,i))>=0&&end<size){
        const id=key+':'+(pos+i)
        try{
          const r=JSON.parse(buf.subarray(i,end).toString())
          if(Date.parse(r.at)>=now-ttl)rows.push({id,r})
        }catch{console.warn('invalid ledger row',id)}
        i=end+1
      }
      db.prepare('INSERT OR REPLACE INTO cursors VALUES(?,?)').run(key,pos+i)
    }
    for(const {id,r} of rows.sort((a,b)=>Date.parse(a.r.at)-Date.parse(b.r.at))){
      if(!db.prepare('SELECT 1 FROM turns WHERE id=?').get(id))observe(db,root,id,r)
    }
    db.exec('COMMIT')
    return rows.length
  }finally{db.close()}
}
if(import.meta.main){
  process.umask(0o077)
  const root=join(homedir(),'.claude-local')
  const [cmd,arg='']=process.argv.slice(2)
  if(cmd==='scan')scan(root)
  else {
    const db=new DatabaseSync(join(root,'codex-byte-watch','audit.sqlite'),{readOnly:true})
    if(cmd==='summary'){
      console.table(db.prepare(`SELECT json_extract(data,'$.phase') phase,outcome,count(*) turns,
        sum(json_extract(data,'$.capture')) bodies,
        count(json_extract(data,'$.comparisons[0].detail')) withDiff,
        sum(json_extract(data,'$.cachedIn')) cached,sum(json_extract(data,'$.freshIn')) fresh
        FROM turns WHERE instr(sid,?)>0 GROUP BY phase,outcome`).all(arg))
    }else if(cmd==='show'&&arg){
      const row=db.prepare('SELECT data FROM turns WHERE id=?').get(arg)
      if(!row)throw Error('unknown audit id')
      console.log(JSON.stringify(JSON.parse(String(row.data)),null,2))
    }else console.table(db.prepare(`SELECT id,datetime(at/1000,'unixepoch') utc,sid,outcome,
      json_extract(data,'$.phase') phase,json_extract(data,'$.cachedIn') cached,
      json_extract(data,'$.freshIn') fresh,coalesce(json_extract(data,'$.comparisons[0].detail.wirePrefixBytes'),
      json_extract(data,'$.comparisons[0].match.wirePrefixBytes'),json_extract(data,'$.match.wirePrefixBytes')) common
      FROM turns WHERE instr(sid,?)>0 ORDER BY at DESC LIMIT 25`).all(arg))
    db.close()
  }
}
