#!/usr/bin/env bun
/**
 * (file: src/catalog-read-key-sync.ts — lives beside the other unit programs so the deploy ships it)
 * Keeps the read key of the availability report in step with the intermediary's own model list.
 *
 * WHY. The report (catalog-availability) lists models through a LiteLLM key whose model whitelist was edited by
 * hand. A model added to config.yaml was therefore invisible to the report — and so absent from the launch menu —
 * until someone remembered to extend the key (12.12.2026: six `lat-*` rows sat hidden for hours). The whitelist
 * does not take wildcards (measured: `glm-*` listed nothing), so the key must carry real names.
 *
 * WHAT. Reads every deployed model name from the intermediary (master key, read-only call), keeps those that match
 * the report's own prefix list (same CATALOG_AVAILABILITY_MODEL_PREFIX the report filters by — one source), and
 * ADDS the missing ones to the key. Never removes: a name already on the key stays. Idempotent; a run that finds
 * nothing to add changes nothing and prints so.
 *
 * Env: LITELLM_URL (default http://127.0.0.1:4000), LITELLM_MASTER_KEY_FILE (env file with LITELLM_MASTER_KEY=),
 *      CATALOG_AVAILABILITY_MODELS_KEY_FILE (the read key on disk, identified by its sha256),
 *      CATALOG_AVAILABILITY_MODEL_PREFIX.  --dry-run prints the plan and writes nothing.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const dry = process.argv.includes('--dry-run')
const url = (process.env['LITELLM_URL'] ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const need = (n: string): string => { const v = process.env[n]; if (!v) { console.error(`${n} is not set`); process.exit(2) } return v }

const masterFile = need('LITELLM_MASTER_KEY_FILE')
const master = readFileSync(masterFile, 'utf8').split('\n').map(l => l.match(/^LITELLM_MASTER_KEY=(.*)$/)?.[1]).find(Boolean)?.replace(/^["']|["']$/g, '')
if (!master) { console.error(`LITELLM_MASTER_KEY not found in ${masterFile}`); process.exit(2) }
const readKey = readFileSync(need('CATALOG_AVAILABILITY_MODELS_KEY_FILE'), 'utf8').trim()
const prefixes = need('CATALOG_AVAILABILITY_MODEL_PREFIX').split(',').map(p => p.trim()).filter(Boolean)
const auth = { Authorization: `Bearer ${master}`, 'Content-Type': 'application/json' }

const j = async (path: string, init?: RequestInit): Promise<any> => {
  const r = await fetch(url + path, { ...init, headers: auth, signal: AbortSignal.timeout(20_000) })
  if (!r.ok) { console.error(`${path} → ${r.status} ${(await r.text()).slice(0, 200)}`); process.exit(1) }
  return r.json()
}

const tokenHash = createHash('sha256').update(readKey).digest('hex')
const info = (await j(`/key/info?key=${tokenHash}`)).info
if (!info) { console.error('the read key on disk is not known to the intermediary'); process.exit(1) }

const deployed: string[] = [...new Set<string>(((await j('/model/info')).data as any[]).map(m => String(m.model_name)))]
const wanted = deployed.filter(id => prefixes.some(p => id.startsWith(p)))
const have = new Set<string>(info.models ?? [])
const missing = wanted.filter(id => !have.has(id))

if (!missing.length) { console.log(`read key ${info.key_alias}: nothing to add (${have.size} models, ${wanted.length} wanted)`); process.exit(0) }
console.log(`read key ${info.key_alias}: adding ${missing.length}: ${missing.join(', ')}${dry ? '   (dry run — nothing written)' : ''}`)
if (dry) process.exit(0)
const out = await j('/key/update', { method: 'POST', body: JSON.stringify({ key: tokenHash, models: [...have, ...missing] }) })
console.log(`read key now carries ${(out.models ?? []).length} models`)
