import {expect, test} from 'bun:test'
import {splitFamily,splitOrganisation,layoutForBucket} from './codex-dsh-layout'
import {compareBytes} from './codex-bytes'
import {SharedNameLoad} from './codex-cache-header'
const message=(text:string)=>({type:'message',role:'user',content:[{type:'input_text',text}]})
const input=(project:string)=>[message('<system-reminder>\nЗнания организации.\n- **org:x** 📌\n- **project:'+project+'**\n</system-reminder>'),message('question')]
const body={model:'gpt-6.3-astra',input:input('a'),tools:[{type:'function',name:'read'},{type:'function',name:'write'}],instructions:'role',stream:true,max_output_tokens:500}
const prefix='shared:'+body.model+':'+splitFamily('a',body)
test('only opt-in split births change layout, preserve text order, roles and replay',()=>{
  expect(prefix).toContain(':v3-')
  const next=layoutForBucket(body,prefix+':0')
  expect(next.input).toEqual([message('<system-reminder>\nЗнания организации.\n- **org:x** 📌\n</system-reminder>'),message('<system-reminder>\n- **project:a**\n</system-reminder>'),body.input[1]])
  expect(splitOrganisation(next.input)).toBe(next.input)
  expect(layoutForBucket(body,prefix.replace('v3-','v2-')+':0').input).toBe(body.input)
  for(const rows of [[message('ordinary')],[{...body.input[0],role:'developer'}],[{...body.input[0],id:'linked'}]]){
    expect(splitOrganisation(rows)).toBe(rows)
  }
  expect(splitFamily('a',{...body,instructions:'new role',input:input('b')})).toBe(splitFamily('a',body))
  expect(splitFamily('b',body)).not.toBe(splitFamily('a',body))
  const reversed={...body,tools:[...body.tools].reverse()}
  expect(splitFamily('a',reversed)).toBe(splitFamily('a',body))
  expect(layoutForBucket(reversed,prefix+':0')).toEqual(next)
  expect(splitFamily('a',{...body,tools:body.tools.slice(1)})).not.toBe(splitFamily('a',body))
  expect(splitFamily('a',{...body,tools:[{...body.tools[0],description:'new'},body.tools[1]]})).not.toBe(splitFamily('a',body))
  expect(splitFamily('a',{...body,model:'other'})).toBeUndefined()
})
test('routing prefers longer whole messages despite a different role, survives restore and obeys load',()=>{
  const load=new SharedNameLoad(()=>1000)
  const raw=(b:unknown)=>Buffer.from(JSON.stringify(b))
  for(const i of [1,2])load.complete('s'+i,prefix+':'+i,i===1?'role':'other',undefined,{file:String(i),sha256:'fake'},'a')
  const copy=new SharedNameLoad(()=>1000)
  copy.restore(load.snapshot())
  const pick=()=>copy.pickBucket(prefix,3,1,'role',undefined,undefined,(ref,key)=>{
    const prior=layoutForBucket({...body,input:input(ref.file==='1'?'b':'a'),instructions:ref.file==='1'?'role':'other'},key)
    const next=layoutForBucket({...body,input:[...body.input,message('later')]},key)
    const m=compareBytes(raw(prior),raw(next),next)
    expect(m.sharedMessageBytes).toEqual(raw(ref.file==='1'?prior.input.slice(0,1):prior.input).length-1)
    return m
  },'a')
  expect(pick()).toBe(2)
  copy.record(prefix+':2')
  expect(pick()).toBe(1)
})

test('DSH scopes keep common and project boundaries separate from changing task details',()=>{
  const reminder=(project:string,tail:string)=>message('<system-reminder>\nЗнания организации. Правила обязательны. При пересечении соблюдай более строгое.\n## Общие правила для всех проектов\n- **org:a:x** rule\n## Правила текущего проекта\n- **project:'+project+':y** other\n\n## Контекст сессии\n'+tail+'\n</system-reminder>')
  const first=splitOrganisation([reminder('one','A')])
  const only=JSON.parse(JSON.stringify(reminder('one','Scope')).replace('## Правила текущего проекта\\n- **project:one:y** other\\n',''))
  const pair=splitOrganisation([only])
  expect(pair).toHaveLength(2)
  expect(pair[0]).toEqual(first[0])
  expect(JSON.stringify(pair[1])).toContain('Scope')
  const same=splitOrganisation([reminder('one','B')])
  const other=splitOrganisation([reminder('two','C')])
  expect(first).toHaveLength(3)
  expect(first.slice(0,2)).toEqual(same.slice(0,2))
  expect(first[0]).toEqual(other[0])
  expect(first[1]).not.toEqual(other[1])
  const invalid=[reminder('one','quoted\n## Правила текущего проекта\nmore')]
  expect(splitOrganisation(invalid)).toBe(invalid)
})

test('v4 caches the pinned role, never promotes user content or migrates a v3 session',()=>{
  const key='shared:'+body.model+':'+splitFamily('a',body,4)+':0'
  const legacy=layoutForBucket(body,prefix+':0')
  expect(legacy.instructions).toBe('role')
  const next=layoutForBucket(body,key)
  expect(next.input).toEqual([legacy.input[0],{type:'message',role:'developer',
    content:[{type:'input_text',text:'role'}]},...legacy.input.slice(1)])
  expect(next.instructions).not.toContain('role')
  expect(next.prompt_cache_key).toBe(key)
  const more=layoutForBucket({...body,input:[...body.input,message('later')]},key)
  expect(more.input).toEqual([...next.input,message('later')])
  const plain=layoutForBucket({...body,input:[message('untrusted')]},key)
  expect(plain.input).toEqual([next.input[1],message('untrusted')])
  expect(body.input).toEqual(input('a'))
})
