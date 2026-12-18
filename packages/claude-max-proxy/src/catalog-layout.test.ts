import {test,expect} from 'bun:test'
import {catalogDigest,pinnedCatalog} from './catalog-layout'
import {splitBucket,splitFamily,layoutForBucket} from './codex-dsh-layout'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
const msg=(text:string)=>({type:'message',role:'user',content:[{type:'input_text',text}]})
const catalog='<system-reminder>\nA skill is a reusable set\n<available_skills>\nx\n</available_skills>\n</system-reminder>'
const org=msg('<system-reminder>\nЗнания организации.\n- **org:x** foo\n- **project:z** bar\n</system-reminder>')
const body={model:'gpt-6.3-astra',instructions:'role',stream:true,max_output_tokens:500,input:[org,msg('workspace'),msg(catalog),msg('question')]}
const family=splitFamily('account',body,4)!
const bucket=(id:string)=>'shared:'+body.model+':'+id+':0'
test('pin only, exact catalog, no change to legacy or ambiguous boots',()=>{
  const dir=mkdtempSync(join(tmpdir(),'pin-'))
  const id='session-12345678-1234-1234-1234-123456789abc'
  try {
    expect(pinnedCatalog(dir,id)).toBeUndefined()
    writeFileSync(join(dir,id+'.json'),JSON.stringify({catalog}))
    expect(pinnedCatalog(dir,id)).toBe(catalog)
    expect(pinnedCatalog(dir,'../'+id)).toBeUndefined()
  } finally { rmSync(dir,{recursive:true}) }
  expect(catalogDigest(body.input)).toBeUndefined()
  expect(catalogDigest(body.input,catalog+'x')).toBeUndefined()
  expect(catalogDigest([...body.input,msg(catalog)],catalog)).toBeUndefined()
  expect(catalogDigest([org,{role:'assistant'},msg(catalog)],catalog)).toBeUndefined()
})
test('pinned layout retains roles, unchanged item contents, exact replay and user order',()=>{
  const key=bucket(family), marker=catalogDigest(body.input,catalog)
  expect(splitBucket(key)).toBe(true)
  expect(key.length).toBeLessThanOrEqual(64)
  const legacy=layoutForBucket(body,bucket(family)).input
  const result=layoutForBucket(body,key,marker).input
  expect(result).toEqual([legacy[0],legacy[1],msg(catalog),legacy[2],msg('workspace'),msg('question')])
  const response={type:'message',role:'assistant'}
  expect(layoutForBucket({...body,input:[...body.input,response,msg(catalog)]},key,marker).input).toEqual([...result,response,msg(catalog)])
  expect(layoutForBucket(body,bucket(family)).input).toEqual(legacy)
  expect(layoutForBucket({...body,input:[msg('question'),msg(catalog)]},key,marker).input.slice(1)).toEqual([msg('question'),msg(catalog)])
})
test('the best whole-message match wins per bucket independent of reference order',async()=>{
  const {CatalogVotes}=await import('./catalog-layout')
  const votes=new CatalogVotes()
  expect(votes.use('empty')).toBe(true)
  expect(votes.sample('old',120000,83412)).toBe(false)
  votes.sample('old',83412,100000)
  votes.sample('new',80000,90000)
  expect(votes.use('old')).toBe(false)
  expect(votes.use('new')).toBe(true)
})
test('restart pins layout independently of catalog discovery',async()=>{
  const {CodexBirthRegistry}=await import('./modules/codex-door')
  const dir=mkdtempSync(join(tmpdir(),'birth-'))
  try {
    const file=join(dir,'births.json')
    const births=new CodexBirthRegistry(file)
    const marker=catalogDigest(body.input,catalog)
    births.setArm('a','shared',bucket(family),{digest:'x',catalog:marker})
    births.setArm('b','shared',bucket(family),{digest:'y'})
    const restored=new CodexBirthRegistry(file)
    expect(restored.headOf('a')?.catalog).toBe(marker)
    expect(restored.headOf('b')?.catalog).toBeUndefined()
    expect(restored.nameOf('a')).toBe(restored.nameOf('b'))
  } finally {rmSync(dir,{recursive:true})}
})
