import {liftCatalog} from './catalog-layout.js'
import { createHash } from 'node:crypto'
import type { ResponsesRequest } from './spark-translate.js'

// v3 is a wire contract. CodexBirthRegistry persists the selected name, so
// restarts and retries reproduce the split even without a DSH lineage file.
// Never infer this layout from the text of an arbitrary API client's prompt.
export const splitBucket = (name: string) =>
  /^shared:gpt-6\.(?:3-astra|2-sol):v[34]-[a-f0-9]{24}:\d+$/.test(name)

export function splitOrganisation(input: unknown[]): unknown[] {
  const first = input[0] as {type?:string;role?:string;content?:unknown[]} | undefined
  if (first?.type !== 'message' || first.role !== 'user' || Object.keys(first).length !== 3 ||
      !Array.isArray(first.content) || first.content.length !== 1) return input
  const block = first.content[0] as {type?:string;text?:string} | undefined
  const text = block?.text
  const open = '<system-reminder>\n', close = '\n</system-reminder>'
  if (block?.type !== 'input_text' || Object.keys(block).length !== 2 ||
      typeof text !== 'string' || !text.startsWith(open + 'Знания организации.') ||
      !text.endsWith(close) || text.indexOf('</system-reminder>') !== text.length - close.length + 1 ||
      text.indexOf('<system-reminder>',1) !== -1) return input
  // Keep the original v3 encoding for existing sessions. New DSH RulePacker
  // scopes are already sorted by the signed layout, including any overrides.
  // Never manufacture boundaries from headings inside a rule or its rationale.
  const project = '\n## Правила текущего проекта\n'
  const context = '\n\n## Контекст сессии\n'
  const scoped = text.startsWith(open + 'Знания организации. Правила обязательны. При пересечении соблюдай более строгое.\n## Общие правила для всех проектов\n')
  const at = text.indexOf(scoped ? project : '\n- **project:')
  const org = text.indexOf('\n- **org:')
  if (org < 0 || (at <= org && !(scoped && at === -1))) return input
  // Only message boundaries qualify for implicit reuse. Preserve both user
  // roles, every rule and its order. Never elevate injected text to developer.
  const part = (value:string) => ({...first,content:[{...block,text:value}]})
  if (scoped) {
    const end = text.indexOf(context)
    // RulePacker omits the project section for general-membership. Preserve
    // the Scope warning in the next message and never invent a project rule.
    if (at === -1) {
      if (end <= org || end !== text.lastIndexOf(context) || text.includes('\n- **project:')) return input
      return [part(text.slice(0,end) + close),part(open + text.slice(end+2)),...input.slice(1)]
    }
    if (at !== text.lastIndexOf(project) || end <= at || end !== text.lastIndexOf(context) ||
        !text.startsWith('- **project:',at+project.length)) return input
    return [part(text.slice(0,at) + close),part(open + text.slice(at+1,end) + close),
      part(open + text.slice(end+2)),...input.slice(1)]
  }
  return [part(text.slice(0,at) + close),part(open + text.slice(at+1)),...input.slice(1)]
}

// DSH votes on order using recent inventories. Two equivalent inventories
// arriving on different hosts can therefore differ only by a permutation.
// Canonicalise plain, uniquely named functions only, preserving every schema.
function orderedTools(tools: unknown[] | undefined) {
  if (!tools?.length) return tools
  const byName = new Map<string,unknown>()
  for (const t of tools) {
    const item = t as {type?:string;name?:string} | undefined
    if (item?.type !== 'function' || typeof item.name !== 'string' || !item.name || byName.has(item.name)) return tools
    byName.set(item.name,t)
  }
  return [...byName.keys()].sort((a,b)=>Number(a.startsWith('mcp__')) - Number(b.startsWith('mcp__'))
    || (a<b ? -1 : a>b ? 1 : 0)).map(name=>byName.get(name))
}

export function splitFamily(account: string, body: ResponsesRequest, version: 3|4 = 3) {
  if (!/^gpt-6\.(?:3-astra|2-sol)$/.test(body.model) || splitOrganisation(body.input) === body.input) return
  // On these models top-level instructions follow input. Different roles can
  // reuse the initial messages, but a different tool schema or order cannot.
  return 'v'+version+'-' + createHash('sha256').update(JSON.stringify([
    account,body.model,orderedTools(body.tools),body.tool_choice,body.reasoning,
  ])).digest('hex').slice(0,24)
}

export function layoutForBucket(body: ResponsesRequest, key: string, catalog?:string): ResponsesRequest {
  if (!splitBucket(key)) return {...body,prompt_cache_key:key}
  const split = splitOrganisation(body.input)
  const input = split !== body.input && key.includes(':v4-') && body.instructions ? liftCatalog(split,catalog) : split
  const base = {...body,...(body.tools && {tools:orderedTools(body.tools)!}),input,prompt_cache_key:key}
  if (!key.includes(':v4-') || !body.instructions || !/^gpt-6\.(?:3-astra|2-sol)$/.test(body.model)) return base
  // GPT-6.2+ renders top-level instructions AFTER the final cache breakpoint.
  // Keep the common organisation message first for cross-role neighbours.
  // Never promote any user text. DSH session-pin owns the stable system prompt.
  // A continuation can lack the bootstrap after handover. Never split the
  // first ordinary user message or place developer guidance after it.
  const at = input === body.input ? 0 : 1
  const developer = {type:'message',role:'developer',content:[{type:'input_text',text:body.instructions}]}
  // The subscription transport expects nonempty instructions. Keep a fixed
  // directive there instead of repeating the full role outside the cache.
  return {...base,instructions:'Follow the developer instructions.',
    input:[...input.slice(0,at),developer,...input.slice(at)]}
}
