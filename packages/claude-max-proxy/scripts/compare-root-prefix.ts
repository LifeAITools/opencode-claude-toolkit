// Reuse the preflight comparator. Only counters and equality flags leave this process.
import { readCodexCapture } from '../src/body-capture.js'
import { matchCapture, sha256Bytes } from '../src/codex-bytes.js'

const [old, current] = JSON.parse(await Bun.stdin.text())
const raw = readCodexCapture(current.file)
const match = raw && sha256Bytes(raw) === current.sha256
  ? matchCapture(old, raw, JSON.parse(raw.toString('utf8'))) : null
console.log(JSON.stringify(match ?? null))
