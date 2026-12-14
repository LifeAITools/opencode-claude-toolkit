import { test, expect } from 'bun:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { recordRoute } from './served-route.js'
test('private per-session route keeps the email domain and replaces a former organization', () => {
  const root = mkdtempSync(join(tmpdir(), 'served-'))
  try {
    recordRoute('id','codex','astra','hello@a.test','Org',root)
    const dir = join(root,'served-routes')
    const file = join(dir,readdirSync(dir)[0]!)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(file,'utf8')).account).toBe('hello@a.test')
    recordRoute('id','open-design','flash','hello@b.test',null,root)
    expect(JSON.parse(readFileSync(file,'utf8'))).toMatchObject({ account:'hello@b.test', organization:null, model:'flash' })
    expect(readdirSync(dir).length).toBe(1)
  } finally { rmSync(root,{recursive:true,force:true}) }
})
