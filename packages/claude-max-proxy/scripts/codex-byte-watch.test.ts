import {test} from 'node:test'
import assert from 'node:assert/strict'
import {diff,scan,result} from './codex-byte-watch.ts'
import {mkdtempSync,mkdirSync,writeFileSync,appendFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {createHash} from 'node:crypto'
const raw=(input:unknown[],reasoning='low')=>Buffer.from(JSON.stringify({input,reasoning}))
const msg=(role:string,text:string)=>({role,content:[{text}]})
test('exact UTF-8 byte and independent reasoning change',()=>{
  const a=raw([msg('user','А"Б\nabc')]),b=raw([msg('user','А"Б\naxy')],'medium')
  const d=diff(a,b)
  assert.equal(d.wirePrefixBytes,a.indexOf('bc'))
  assert.equal(d.new?.path,'$.input[0].content[0].text')
  assert.equal(d.old?.next.slice(0,2),'bc')
  assert.equal(d.fields?.reasoning.new.path,'$.reasoning')
  assert.equal(diff(a,a).equal,true)
  assert.equal(diff(raw(['а']),raw(['б'])).wirePrefixBytes,raw(['а']).indexOf('а')+1)
})
test('append, truncate and protected excerpt',()=>{
  assert.equal(diff(raw([1]),raw([1,2])).change,'append')
  assert.equal(diff(raw([1,2]),raw([1])).change,'truncate')
  assert.equal(diff(raw(['password=one']),raw(['password=two'])).new?.redacted,true)
  assert.equal(result({freshIn:50,cachedIn:0}),'unknown')
})
test('shadow comparison preserves original wire',()=>{
  const make=(role:string)=>raw([msg('user','org'),msg('developer',role),
    msg('user','<system-reminder>\n## Правила текущего проекта\ncommon'),
    msg('user','<system-reminder>\n## Контекст сессии\n')])
  const d=diff(make('A'),make('B'))
  assert.ok(d.shadowProjectFirstBytes!>d.wirePrefixBytes)
})
test('duplicate payloads, split writes, missing captures, retention and replay',()=>{
  const dir=mkdtempSync(join(tmpdir(),'bytes-test-'))
  try{
    mkdirSync(join(dir,'codex-usage'));mkdirSync(join(dir,'proxy-body-dumps'))
    const path=join(dir,'codex-usage','codex-usage-1.jsonl')
    const body=raw(['abc']),hash=createHash('sha256').update(body).digest('hex')
    writeFileSync(join(dir,'proxy-body-dumps','proxy-test.json'),body)
    const row={at:new Date().toISOString(),cache:{phase:'first',snapshot:{file:'proxy-test',sha256:hash}},
      cachedIn:0,freshIn:28,sessionId:'a',cacheCounter:'reported'}
    writeFileSync(path,JSON.stringify(row)+'\n'+JSON.stringify({...row,cachedIn:10,placement:{winner:{sha256:hash}}}))
    assert.equal(scan(dir),1)
    appendFileSync(path,'\n'+JSON.stringify({...row,cacheCounter:'unknown',requestSha256:'bad'})+'\n')
    assert.equal(scan(dir),2);assert.equal(scan(dir),0)
    const db=new DatabaseSync(join(dir,'codex-byte-watch','audit.sqlite'))
    const rows=db.prepare('select data from turns order by rowid').all().map(r=>JSON.parse(String(r.data)))
    assert.deepEqual(rows.map(r=>r.outcome),['miss','hit','unknown'])
    assert.equal(rows[1].comparisons[0].detail.equal,true)
    assert.equal(rows[2].capture,false)
    scan(dir,Date.now()+49*3600000)
    assert.equal(db.prepare('select count(*) n from turns').get()?.n,0)
    db.close()
  }finally{rmSync(dir,{recursive:true,force:true})}
})
