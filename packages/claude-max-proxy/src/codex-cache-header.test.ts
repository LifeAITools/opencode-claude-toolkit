import { createHash } from 'node:crypto'
import { describe, test, expect } from 'bun:test'
import { SharedNameLoad, bucketOf, cacheBucketOf, chooseCacheSessionHeader } from './codex-cache-header'

const base = { sessionId: 'ses_1', model: 'gpt-6.2-sol', role: 'coding agent', bornAfterEnable: true, approxTokens: 5000 as number | null }

describe('chooseCacheSessionHeader', () => {
  test('percent 0 (default) → the session number, comparison off', () => {
    expect(chooseCacheSessionHeader({ ...base, percent: 0 })).toEqual({ value: 'ses_1', arm: 'off' })
  })
  test('percent 100 → every session shares one header per MODEL, whatever the profession', () => {
    expect(chooseCacheSessionHeader({ ...base, percent: 100 })).toEqual({ value: 'shared:gpt-6.2-sol', arm: 'shared' })
    expect(chooseCacheSessionHeader({ ...base, role: 'reviewer', percent: 100 }).value).toBe('shared:gpt-6.2-sol')
    expect(chooseCacheSessionHeader({ ...base, sessionId: 'ses_2', model: 'gpt-6.3-astra', percent: 100 }).value).toBe('shared:gpt-6.3-astra')
  })
  test('an unknown role shares too: the name depends on the model only', () => {
    expect(chooseCacheSessionHeader({ ...base, role: null, percent: 100 })).toEqual({ value: 'shared:gpt-6.2-sol', arm: 'shared' })
  })
  test('no session number → nothing to choose', () => {
    expect(chooseCacheSessionHeader({ ...base, sessionId: '', percent: 100 }).arm).toBe('off')
  })
  test('the bucket is stable, in 0..99, and splits sessions both ways at 50%', () => {
    expect(bucketOf('ses_1')).toBe(bucketOf('ses_1'))
    let shared = 0
    for (let i = 0; i < 1000; i++) {
      const b = bucketOf('session-' + i)
      expect(b).toBeGreaterThanOrEqual(0); expect(b).toBeLessThan(100)
      if (chooseCacheSessionHeader({ ...base, sessionId: 'session-' + i, percent: 50 }).arm === 'shared') shared++
    }
    expect(shared).toBeGreaterThan(400); expect(shared).toBeLessThan(600)
  })
  test('a control session keeps its own number; the same session never changes group', () => {
    for (let i = 0; i < 200; i++) {
      const id = 'session-' + i
      const a = chooseCacheSessionHeader({ ...base, sessionId: id, percent: 30 })
      const b = chooseCacheSessionHeader({ ...base, sessionId: id, percent: 30 })
      expect(a).toEqual(b)
      if (a.arm === 'control') expect(a.value).toBe(id)
    }
  })
  test('a session born before the comparison is never touched, whatever its bucket', () => {
    expect(chooseCacheSessionHeader({ ...base, bornAfterEnable: false, percent: 100 })).toEqual({ value: 'ses_1', arm: 'off' })
  })
  test('new large sessions use the same selector; unknown size stays isolated', () => {
    for (const approxTokens of [30_001, 79_515, 900_000]) {
      const large = { ...base, approxTokens, percent: 100, toolsHash: 'tools', buckets: 3, pickBucket: () => 2 }
      expect(chooseCacheSessionHeader(large)).toEqual({ value: 'shared:gpt-6.2-sol:tools:2', arm: 'shared' })
      expect(chooseCacheSessionHeader({ ...large, bornAfterEnable: false }).arm).toBe('off')
    }
    expect(chooseCacheSessionHeader({ ...base, approxTokens: 30_000, percent: 100 }).arm).toBe('shared')
    expect(chooseCacheSessionHeader({ ...base, approxTokens: null, percent: 100 }).arm).toBe('off')
  })
  test('out-of-range percent is clamped, garbage means off', () => {
    expect(chooseCacheSessionHeader({ ...base, percent: 250 }).arm).toBe('shared')
    expect(chooseCacheSessionHeader({ ...base, percent: -5 }).arm).toBe('off')
    expect(chooseCacheSessionHeader({ ...base, percent: NaN }).arm).toBe('off')
  })

  test('without a tools hash the shared name is one per model (as before the buckets)', () => {
    expect(chooseCacheSessionHeader({ ...base, percent: 100 }).value).toBe('shared:gpt-6.2-sol')
  })
  test('with a tools hash the name carries it and a bucket; another tool set gets its own name', () => {
    const a = chooseCacheSessionHeader({ ...base, percent: 100, toolsHash: 'aaaaaaaa', buckets: 1 })
    const b = chooseCacheSessionHeader({ ...base, percent: 100, toolsHash: 'bbbbbbbb', buckets: 1 })
    expect(a.value).toBe('shared:gpt-6.2-sol:aaaaaaaa:0')
    expect(b.value).toBe('shared:gpt-6.2-sol:bbbbbbbb:0')
  })
})

describe('cacheBucketOf', () => {
  test('one bucket means bucket 0 whatever the session; the number is stable', () => {
    expect(cacheBucketOf('x', 1)).toBe(0)
    expect(cacheBucketOf('ses_1', 3)).toBe(cacheBucketOf('ses_1', 3))
  })
  test('sessions spread over the buckets roughly evenly and stay in range', () => {
    const n = 3, c = [0, 0, 0]
    for (let i = 0; i < 3000; i++) { const b = cacheBucketOf('session-' + i, n); expect(b).toBeGreaterThanOrEqual(0); expect(b).toBeLessThan(n); c[b]!++ }
    for (const x of c) { expect(x).toBeGreaterThan(800); expect(x).toBeLessThan(1200) }
  })
  test('bucket does not follow the group: inside the shared 10% every bucket still gets sessions', () => {
    const n = 3, c = [0, 0, 0]
    for (let i = 0; i < 20000; i++) { const id = 'session-' + i; if (bucketOf(id) < 10) c[cacheBucketOf(id, n)]!++ }
    for (const x of c) expect(x).toBeGreaterThan(450)
  })
  test('garbage bucket counts mean one bucket; a huge count is capped at 64', () => {
    expect(cacheBucketOf('ses_1', NaN)).toBe(0)
    expect(cacheBucketOf('ses_1', 0)).toBe(0)
    expect(cacheBucketOf('ses_1', 100000)).toBeLessThan(64)
  })
})

describe('SharedNameLoad', () => {
  const prefix = 'shared:sol:abcd'
  test('cold fill, exact cap, saturation, rolling expiry', () => {
    let now = 0
    const l = new SharedNameLoad(() => now)
    const pick = () => l.pickBucket(prefix, 2, 2)
    expect(pick()).toBe(0)
    l.record(prefix + ':0')
    expect(pick()).toBe(0)
    l.record(prefix + ':0')
    expect(pick()).toBe(1)
    for (let i = 0; i < 3; i++) l.record(prefix + ':1')
    l.complete('busy', prefix + ':1', 'near')
    expect(l.pickBucket(prefix, 2, 2, 'near')).toBe(0)
    now = 60_000
    expect(l.perMinute(prefix + ':1')).toBe(0)
    expect(l.pickBucket(prefix, 2, 2, 'near')).toBe(1)
  })
  test('longer continuous prefix wins over recency, tails and unrelated tools', () => {
    let now = 1
    const l = new SharedNameLoad(() => now)
    const common = 'я'.repeat(256)
    const pick = () => l.pickBucket(prefix, 3, 1, common + 'end')
    l.complete('first', prefix + ':2', common + 'other')
    now++
    l.complete('second', prefix + ':1', 'x' + common.slice(1) + 'end')
    l.complete('third', 'shared:sol:other:0', common + 'end')
    expect(pick()).toBe(2)
    l.record(prefix + ':2')
    expect(pick()).toBe(1)
    now += 1800_000
    expect(pick()).toBe(0)
  })
  test('direct reference, then trunk, then recency within identical translated prefixes', () => {
    let now = 0
    const l = new SharedNameLoad(() => ++now)
    l.complete('parent', prefix + ':2', 'same', 'root')
    l.complete('sibling', prefix + ':1', 'same', 'root')
    l.complete('other', prefix + ':0', 'same', 'other')
    const lineage = { parent: createHash('sha256').update('parent').digest('hex').slice(0, 32), trunk: 'root' }
    const pick = () => l.pickBucket(prefix, 3, 1, 'same', lineage)
    expect(pick()).toBe(2)
    l.record(prefix + ':2')
    expect(pick()).toBe(1)
    l.complete('sibling', prefix + ':1', 'different', 'root')
    expect(pick()).toBe(0)
  })
})

test('bucket history survives restart without retaining text or extending warmth', () => {
  let now = 100
  const before = new SharedNameLoad(() => now)
  before.record('shared:model:tools:1')
  before.complete('session', 'shared:model:tools:1', 'private instructions', 'root')
  const data = JSON.stringify(before.snapshot())
  expect(data).not.toContain('private instructions')
  const after = new SharedNameLoad(() => now)
  after.restore(JSON.parse(data))
  expect(after.perMinute('shared:model:tools:1')).toBe(1)
  expect(after.pickBucket('shared:model:tools', 3, 10, 'private instructions')).toBe(1)
  now += 1800000
  const stale = new SharedNameLoad(() => now)
  stale.restore(JSON.parse(data))
  expect(stale.snapshot()).toEqual({ hits: [], recent: [] })
})

test('birth audit retains capped neighbors and prefix lengths without affecting the choice', () => {
  const load = new SharedNameLoad(() => 123456)
  const prefix = 'shared:sol:tools'
  const head = 'я'.repeat(128) + 'private'
  load.complete('private-session', prefix + ':0', head)
  load.complete('sibling', prefix + ':1', head + 'x')
  load.record(prefix + ':0')
  let audit: any
  const chosen = load.pickBucket(prefix, 3, 1, head, undefined, v => { audit = v })
  expect(chosen).toBe(load.pickBucket(prefix, 3, 1, head))
  expect(audit).toMatchObject({ loads: [1, 0, 0], cap: 1, selected: 1 })
  expect(audit.candidates[0]).toMatchObject({ bucket: 0, exact: true, prefixBytes: 263 })
  expect(audit.candidates[1]).toMatchObject({ bucket: 1, exact: false, prefixBytes: 256 })
  expect(JSON.stringify(audit)).not.toContain('private')
})

test('break a tie using actual history bytes before relation or recency', () => {
  const load = new SharedNameLoad(() => 123456)
  const prefix = 'shared:sol:tools'
  for (const i of [1, 0]) load.complete('s'+i, prefix+':'+i, 'head', 'root', {file:String(i),sha256:'test'})
  const selected = load.pickBucket(prefix, 2, 10, 'head',
    {trunk:'root',parent:createHash('sha256').update('s0').digest('hex').slice(0,32)}, undefined,
    ref => ({ inputPrefixBytes:ref.file==='1'? 101:100, sameChoice:true, sameTools:true, sameInstructions:true,
      sameKey:false, instructionPrefixBytes:4, oldWireBytes:200, wireBytes:200, wirePrefixBytes:120, oldInputBytes:110, inputBytes:110 }))
  expect(selected).toBe(1)
})

test('30 minute sliding window, no renewal by reads or restart, account scoped', () => {
  let now = 100
  const prefix = 'shared:sol:tools'
  let load = new SharedNameLoad(() => now)
  const pick = (account = 'a') => load.pickBucket(prefix, 3, 10, 'same', undefined, undefined, undefined, account)
  load.complete('s', prefix + ':2', 'same', undefined, undefined, 'a')
  now += 29 * 60000
  expect(pick()).toBe(2)
  expect(pick('b')).toBe(0)
  load.complete('s', prefix + ':2', 'same', undefined, undefined, 'a')
  now += 30 * 60000 - 1
  const restored = new SharedNameLoad(() => now)
  restored.restore(load.snapshot())
  load = restored
  expect(pick()).toBe(2)
  now += 1
  expect(pick()).toBe(0)
})

test('DSH family groups common bytes across roles with account and choice isolation', async()=>{
  const {commonFamily}=await import('./codex-cache-header')
  const shared='rules'.repeat(250)
  const tools=[{name:'read',description:'D'.repeat(4500)}]
  const family=commonFamily('a',tools,shared+'role1',null)!
  expect(family).toMatch(/^v2-[a-f0-9]{24}$/)
  expect(commonFamily('a',[...tools,{name:'extra'}],shared+'role2',null)).toBe(family)
  expect(commonFamily('a',tools,shared,'required')).not.toBe(family)
  expect(commonFamily('b',tools,shared,null)).not.toBe(family)
  expect(commonFamily('a',tools,'other'+shared,null)).not.toBe(family)
  expect(commonFamily('a',[],shared,null)).toBeUndefined()
  const prefix='shared:model:'+family
  const load=new SharedNameLoad(()=>1000)
  for(const i of [1,2])load.complete('s'+i,prefix+':'+i,shared,undefined,{file:String(i),sha256:'fake'},'a')
  let audit:any
  const pick=(valid:boolean)=>load.pickBucket(prefix,3,2,shared,undefined,v=>audit=v,
    ref=>({inputPrefixBytes:ref.file==='1'?90000:1, sameChoice:true,sameTools:false,sameInstructions:true,
      sameKey:valid,toolPrefixBytes:ref.file==='1'?4200:4500,instructionPrefixBytes:1100,
      oldWireBytes:120000,wireBytes:120000,wirePrefixBytes:80000,oldInputBytes:90100,inputBytes:90100}),'a')
  expect(pick(true)).toBe(2)
  expect(audit.neighbour).toMatchObject({sameTools:false,toolPrefixBytes:4500,inputPrefixBytes:0,comparedInputBytes:1})
  load.record(prefix+':2'); load.record(prefix+':2')
  expect(pick(true)).toBe(1)
  expect(pick(false)).toBe(0)
})
