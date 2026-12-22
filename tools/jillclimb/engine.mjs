// Local Jillclimb replay host. Node 24. No application or service imports.
// Only --setup uses the network. Keep the wrapper and Wasm pinned as a pair.
import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const pins = {
  'engine.js': [12393, 'a5dcf4d6d536a63211d9a967ed1d65905cb12336df0c2f61322e12d22c5fb555'],
  'engine_bg.wasm': [15765436, 'ef0dad15fecfea83e2705c4b386774db8ad90fc8037660dbab40f63ae5edd3df'],
}
const file = fileURLToPath(import.meta.url)
export const engineHash = pins['engine_bg.wasm'][1]
const cache = () => resolve(process.env.JILLCLIMB_DIR || join(homedir(), '.cache', 'jillclimb', engineHash))
const sha = (data) => createHash('sha256').update(data).digest('hex')
const check = (ok, message) => {
  if (!ok) throw Error(message)
}

function verified(name, data) {
  const [size, hash] = pins[name]
  check(data.length === size && sha(data) === hash, 'Integrity check failed for ' + name)
  return data
}

async function setup() {
  const dir = cache()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const [name, [size]] of Object.entries(pins)) {
    const dest = join(dir, name)
    try {
      verified(name, readFileSync(dest))
      continue
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
    const response = await fetch('https://jillclimb.openai.chatgpt.site/' + name, {
      redirect: 'error',
      signal: AbortSignal.timeout(60000),
    })
    check(response.ok, 'Download failed for ' + name + ': ' + response.status)
    const bytes = Buffer.alloc(size)
    let offset = 0
    for await (const part of response.body) {
      check(offset + part.length <= size, 'Unexpected download size for ' + name)
      bytes.set(part, offset)
      offset += part.length
    }
    const tmp = dest + '.' + process.pid
    writeFileSync(tmp, verified(name, bytes.subarray(0, offset)), { flag: 'wx', mode: 0o600 })
    renameSync(tmp, dest)
  }
  console.log('Verified Jillclimb ' + engineHash)
}

// Only named imports of explicitly listed, reviewed modules are flattened.
// This is intentionally a tiny adapter for known local sources, not a bundler.
export function asScript(source, allowed = []) {
  const result = source
    .replace(/^import\s*\{[\w,\s]+\}\s*from\s*['"]([^'"]+)['"];?[ \t]*$/gm, (_, path) => {
      check(allowed.includes(path), 'Unexpected import ' + path)
      return ''
    })
    .replace(/^export (?=(?:const|let|class|function|async function) )/gm, '')
  check(!/^\s*(import\b|export\b)/m.test(result), 'Unsupported import/export in guest source')
  return result
}

export function call(fn, ...args) {
  return '(' + String(fn) + ')(...JSON.parse(' + JSON.stringify(JSON.stringify(args)) + '))'
}

// Each decision is restored from a clean, separate session. Candidate
// text is never imported into Node or mixed with the reference rules.
export function comparePolicy(inputs, options, baseline, args = process.argv.slice(2)) {
  check(
    !args.length || (args.length === 2 && args[0] === '--candidate'),
    'Usage: replay.mjs [--candidate FILE]',
  )
  let source = String(baseline)
  if (args.length) {
    const fd = openSync(args[1], constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const info = fstatSync(fd)
      check(info.isFile() && info.size > 0 && info.size <= 16384, 'Invalid candidate file size')
      const bytes = Buffer.alloc(info.size)
      check(readSync(fd, bytes, 0, bytes.length, 0) === bytes.length, 'Short candidate read')
      source = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } finally {
      closeSync(fd)
    }
  }
  const { rows, planHash } = replay({
    setup: ['const decide = (' + source + '\n)'],
    branches: inputs.map((input, i) => ({
      name: 'decision-' + i,
      expr: 'decide(JSON.parse(' + JSON.stringify(JSON.stringify(input)) + '))',
    })),
  })
  const actions = rows.map((r) => r.value)
  const reference = inputs.map((input) => baseline(input))
  check(
    [...reference, ...actions].every((action) => options.includes(action)),
    'Invalid policy action',
  )
  const changed = actions.filter((action, i) => action !== reference[i]).length
  if (!args.length) check(changed === 0, 'Baseline policy diverged')
  return { engineHash, candidate: !!args.length, sourceHash: sha(source), planHash, changed, actions }
}

// Only the trusted adapter runs in the parent. Nothing from the guest becomes
// host code, a path, an environment variable or a command-line flag.
export function replay({ setup, branches }, { dir = cache(), timeout = 20000, fuel = 10000000 } = {}) {
  check(Array.isArray(setup) && setup.length <= 16, 'Unexpected setup size')
  check(Array.isArray(branches) && branches.length > 0 && branches.length <= 64, 'Expected 1–64 branches')
  const names = new Set()
  for (const { name, expr, then } of branches) {
    check(
      typeof name === 'string' && name.length > 0 && name.length <= 96 && !names.has(name),
      'Invalid or duplicate branch name',
    )
    names.add(name)
    check(
      typeof expr === 'string' && (then === undefined || typeof then === 'string'),
      'Expected branch expression',
    )
  }
  for (const js of [...setup, ...branches.flatMap((b) => [b.expr, b.then ?? ''])])
    check(typeof js === 'string' && Buffer.byteLength(js) <= 65000, 'Guest source size exceeds limit')
  check(Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 30000, 'Invalid timeout')
  check(Number.isSafeInteger(fuel) && fuel > 0 && fuel <= 10000000, 'Invalid fuel limit')
  const input = JSON.stringify({ setup, branches, fuel })
  check(Buffer.byteLength(input) <= 1024 * 1024, 'Plan size exceeds 1 MiB')
  const paths = Object.keys(pins).map((name) => join(resolve(dir), name))
  const child = spawnSync(
    process.execPath,
    [
      '--permission',
      '--allow-fs-read=' + file,
      ...paths.map((path) => '--allow-fs-read=' + path),
      '--wasm-max-mem-pages=2048',
      '--max-old-space-size=128',
      file,
      '--worker',
      ...paths,
    ],
    { input, env: {}, encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024 },
  )
  if (child.error?.code === 'ETIMEDOUT') throw Error('Jillclimb timeout')
  if (child.error) throw child.error
  check(child.status === 0, child.stderr.slice(0, 500) || 'Jillclimb worker stopped')
  return { engineHash, planHash: sha(input), ...JSON.parse(child.stdout) }
}

async function worker() {
  const [js, wasm] = Object.keys(pins).map((name, i) => verified(name, readFileSync(process.argv[3 + i])))
  const { initSync, Session } = await import('data:text/javascript;base64,' + js.toString('base64'))
  initSync({ module: new WebAssembly.Module(wasm) })
  const { setup, branches, fuel } = JSON.parse(readFileSync(0, 'utf8'))
  let totalFuel = 0
  function run(s, source) {
    const before = s.fuel()
    const raw = s.run(source)
    totalFuel += s.fuel() - before
    // The demo reports fuel on return. The parent enforces the hard timeout.
    check(s.fuel() <= fuel && totalFuel <= 80000000, 'Guest fuel exceeded')
    check(Buffer.byteLength(raw) <= 32768, 'Guest output too large')
    const answer = JSON.parse(raw)
    check(
      !answer.diagnostic && !answer.unhandled,
      'Guest error: ' + JSON.stringify(answer.diagnostic).slice(0, 260),
    )
    return answer.completion
  }
  function evaluate(session, expr) {
    const text = run(
      session,
      'JSON.stringify((' +
        expr +
        '\n),(_,v)=>{if(typeof v==="number"&&!Number.isFinite(v))throw Error("nonfinite");return v})',
    )
    check(typeof text === 'string' && Buffer.byteLength(text) <= 16384, 'Expected bounded JSON output')
    return JSON.parse(text)
  }
  function save(session) {
    const snapshot = session.save()
    check(snapshot.byteLength <= 16777216, 'Snapshot size exceeds 16 MiB')
    return snapshot
  }
  const root = new Session()
  totalFuel = root.fuel() // Include built-in initialization once per job.
  let checkpoint, setupFuel
  try {
    for (const source of setup) run(root, '"use strict";\n' + source)
    checkpoint = save(root)
    setupFuel = root.fuel()
  } finally {
    root.free()
  }
  const rows = branches.map(({ name, expr, then }) => {
    const s = Session.restore(checkpoint)
    try {
      check(s.fuel() === setupFuel, 'Restored fuel mismatch')
      const row = { name, value: evaluate(s, expr) }
      if (then !== undefined) {
        const fork = Session.restore(save(s))
        try {
          row.next = evaluate(s, then)
          check(JSON.stringify(row.next) === JSON.stringify(evaluate(fork, then)), 'Nested replay mismatch')
        } finally {
          fork.free()
        }
      }
      return { ...row, fuel: s.fuel() - setupFuel }
    } catch (err) {
      throw Error(name + ': ' + err.message)
    } finally {
      s.free()
    }
  })
  process.stdout.write(JSON.stringify({ snapshotBytes: checkpoint.byteLength, setupFuel, totalFuel, rows }))
}

if (process.argv[1] && resolve(process.argv[1]) === file) {
  try {
    if (process.argv[2] === '--setup') await setup()
    else if (process.argv[2] === '--worker') await worker()
    else throw Error('Use --setup or run the project replay')
  } catch (err) {
    console.error(
      err.code === 'ENOENT' ? 'Jillclimb missing. Run engine.mjs --setup first.' : err.message.slice(0, 400),
    )
    process.exitCode = 1
  }
}
