import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'

// DSH session-pin writes only source.kind=skill-catalog into this field.
// A matching heading in ordinary user text is never sufficient for admission.
export function pinnedCatalog(dir:string, session:string) {
  if (!/^(?:session-)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(session)) return
  try {
    const {catalog}=JSON.parse(readFileSync(join(dir,session+'.json'),'utf8'))
    if (typeof catalog==='string' && catalog.startsWith('<system-reminder>\nA skill is a reusable set') &&
        catalog.includes('\n<available_skills>\n') && catalog.endsWith('\n</system-reminder>')) return catalog
  } catch { /* No pin on this host: retain the existing v4 family. */ }
}

const digest=(text:string)=>createHash('sha256').update(text).digest('hex')
function position(input:unknown[],matches:(text:string)=>boolean) {
  let index=-1
  for (let i=1;i<Math.min(input.length,24);i++) {
    const item=input[i] as any
    if (item?.type!=='message'||item.role!=='user') break
    const part=item.content?.[0]
    if (Object.keys(item).length!==3 || !Array.isArray(item.content) || item.content.length!==1 ||
      part?.type!=='input_text'||Object.keys(part).length!==2||typeof part.text!=='string') continue
    if (!matches(part.text)) continue
    if (index!==-1) return -1
    index=i
  }
  return index
}


// Persist only the digest in the session's PinnedHead. Different catalogs
// can still share the existing v4 bucket and the entire organisation prefix.
export function catalogDigest(input:unknown[], catalog?:string) {
  if (catalog && position(input,t=>t===catalog)>0) return digest(catalog)
}

export function liftCatalog(input:unknown[],marker?:string) {
  if (!marker) return input
  const i=position(input,t=>t.startsWith('<system-reminder>\nA skill is a reusable set') && digest(t)===marker)
  if (i<2) return input
  return [input[0],input[i],...input.slice(1,i),...input.slice(i+1)]
}

// Each bucket has several neighbors. Compare the best complete message
// boundary per layout in that bucket, never the last visited reference.
export class CatalogVotes {
  private best=new Map<string,[number,number]>()
  sample(key:string,normal=0,packed=0) {
    const [a,b]=this.best.get(key)??[0,0]
    this.best.set(key,[Math.max(a,normal),Math.max(b,packed)])
    return packed>=normal
  }
  reset() { this.best.clear() }
  report(key:string) {
    const [originalBytes,catalogFirstBytes]=this.best.get(key)??[0,0]
    return {originalBytes,catalogFirstBytes,catalogFirst:this.use(key)}
  }
  use(key:string) {
    const pair=this.best.get(key)
    return !pair || pair[1]>=pair[0]
  }
}
