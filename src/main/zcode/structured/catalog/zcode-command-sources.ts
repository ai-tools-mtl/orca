import { open, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AgentSessionSlashCommand } from '../../../../shared/agent-session/agent-session-wire'

// Host-side enumeration for the sources the C6 run of record (08-01, probe 10-command-catalog,
// 2026-12-06) showed the runtime's `skills/referenceCatalog` answer does NOT list — verdict class
// `catalog-partial:user-commands-zcode,ws-commands-zcode,plugin-cache-skills` — plus the three
// not-exercisable compat roots ported regardless (A-C6-2): <ws>/.agents/skills,
// <ws>/.agents/commands and ~/.agents/commands. The sources the verdict showed covered
// (~/.zcode/skills, ~/.agents/skills, <ws>/.zcode/skills) stay out: the runtime answer owns them.
// Readers are read-only opens over these known roots, bounded depth (T-08-19); rows carry names
// and description fields only — never a file body, never frontmatter beyond the description
// (T-08-17). An absent or unreadable source contributes nothing, never an error row.

/** Frontmatter parse reads only the head; a longer body can never enter a row (T-08-17). */
const FRONTMATTER_HEAD_BYTES = 16_384

/** One unhydrated host entry: the name plus where its description would come from. */
type HostCommandEntry = {
  name: string
  kind: 'command' | 'skill'
  /** Commands read their own frontmatter; skills read <skill>/SKILL.md. */
  file: string | null
}

/** One host enumeration root; `read` never throws and never writes (T-08-19). */
type CommandSourceRoot = {
  /** The C6 per-source key this root covers, named in the merge order for the provenance. */
  source: string
  read: () => Promise<HostCommandEntry[]>
}

/** The leading `---` block's `field:` value; undefined when absent or unparseable (A-C3-4 keeps the name). */
function frontmatterField(head: string, field: string): string | undefined {
  if (!head.startsWith('---')) {
    return undefined
  }
  const end = head.indexOf('\n---', 3)
  if (end === -1) {
    return undefined
  }
  for (const line of head.slice(3, end).split('\n')) {
    const match = /^([A-Za-z-]+):[ \t]*(.*)$/.exec(line)
    const value = match?.[1] === field ? match[2]?.replace(/^["']|["']$/g, '') : undefined
    if (value) {
      return value
    }
  }
  return undefined
}

/** The file's first bytes; a bounded read, not a whole-file one. */
async function readHead(file: string, bytes: number): Promise<string> {
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(bytes)
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0)
    return buffer.toString('utf8', 0, bytesRead)
  } finally {
    await handle.close()
  }
}

/** The directory's subdirectory names, sorted; [] when absent or unreadable, never an error row. */
async function readSortedSubdirs(root: string): Promise<string[]> {
  try {
    const dirents = await readdir(root, { withFileTypes: true })
    // Plain directories only: symlinked entries are skipped per the recorded probe walk (the
    // symlink aliases of the covered roots ride the runtime answer instead).
    return dirents
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

/** The markdown command files of one command directory; the name is the filename stem. */
async function readMarkdownCommands(dir: string): Promise<HostCommandEntry[]> {
  try {
    const dirents = await readdir(dir, { withFileTypes: true })
    return dirents
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => entry.name.slice(0, -'.md'.length))
      .sort()
      .map((stem) => ({ name: stem, kind: 'command', file: join(dir, `${stem}.md`) }))
  } catch {
    return []
  }
}

/** One skills root: each skill folder's SKILL.md carries the description, the path identifies it. */
async function readSkillDirs(root: string): Promise<HostCommandEntry[]> {
  const names = await readSortedSubdirs(root)
  return names.map((name) => ({ name, kind: 'skill', file: join(root, name, 'SKILL.md') }))
}

/** The plugin-cache skill family: ~/.zcode/cli/plugins/cache/<marketplace>/<plugin>/<version>/skills. */
async function readPluginCacheSkillEntries(): Promise<HostCommandEntry[]> {
  const cacheRoot = join(homedir(), '.zcode', 'cli', 'plugins', 'cache')
  const entries: HostCommandEntry[] = []
  // Three bounded levels (T-08-19); each level sorted, so a plugin cached at several versions
  // yields a deterministic order and the merge's first-wins keeps one row per name.
  for (const marketplace of await readSortedSubdirs(cacheRoot)) {
    for (const plugin of await readSortedSubdirs(join(cacheRoot, marketplace))) {
      for (const version of await readSortedSubdirs(join(cacheRoot, marketplace, plugin))) {
        entries.push(
          ...(await readSkillDirs(join(cacheRoot, marketplace, plugin, version, 'skills')))
        )
      }
    }
  }
  return entries
}

/**
 * The uncovered roots, most specific first (A-C3-1: the more specific root wins a duplicate name).
 * The published order is this root order, names sorted within each root (A-C3-2).
 */
function commandSourceRoots(workspacePath: string): CommandSourceRoot[] {
  const home = homedir()
  return [
    {
      source: 'ws-commands-zcode',
      read: () => readMarkdownCommands(join(workspacePath, '.zcode', 'commands'))
    },
    {
      source: 'ws-commands-agents',
      read: () => readMarkdownCommands(join(workspacePath, '.agents', 'commands'))
    },
    {
      source: 'ws-skills-agents',
      read: () => readSkillDirs(join(workspacePath, '.agents', 'skills'))
    },
    {
      source: 'user-commands-zcode',
      read: () => readMarkdownCommands(join(home, '.zcode', 'commands'))
    },
    {
      source: 'user-commands-agents',
      read: () => readMarkdownCommands(join(home, '.agents', 'commands'))
    },
    { source: 'plugin-cache-skills', read: readPluginCacheSkillEntries }
  ]
}

/** Enumerate every uncovered root, one entry per name; the first root naming a name owns it (A-C3-1). */
async function enumerateHostCommandEntries(workspacePath: string): Promise<HostCommandEntry[]> {
  if (!workspacePath) {
    // The workspace roots key on the chat's cwd; a mis-keyed request enumerates nothing rather
    // than resolving '.zcode' paths against the process cwd.
    return []
  }
  const entries: HostCommandEntry[] = []
  const seen = new Set<string>()
  for (const root of commandSourceRoots(workspacePath)) {
    for (const entry of await root.read()) {
      if (!seen.has(entry.name)) {
        seen.add(entry.name)
        entries.push(entry)
      }
    }
  }
  return entries
}

/**
 * The host rows of the published catalog, in merge order: workspace roots, user roots, then the
 * plugin cache. Descriptions hydrate after the dedupe, so only surviving rows open a file.
 */
export async function readZcodeHostCommandRows(
  workspacePath: string
): Promise<AgentSessionSlashCommand[]> {
  const rows: AgentSessionSlashCommand[] = []
  for (const entry of await enumerateHostCommandEntries(workspacePath)) {
    let description: string | undefined
    if (entry.file) {
      try {
        description = frontmatterField(
          await readHead(entry.file, FRONTMATTER_HEAD_BYTES),
          'description'
        )
      } catch {
        description = undefined // An unreadable body keeps the name with no description (A-C3-4).
      }
    }
    rows.push({
      name: entry.name,
      kind: entry.kind,
      ...(description ? { description } : {}),
      ...(entry.kind === 'skill' && entry.file ? { path: entry.file } : {})
    })
  }
  return rows
}

/**
 * The recorded precedence (A-C3-1), stated: runtime rows keep their order and shape byte-for-byte
 * and win every name they provide; host rows follow in root order, and a host name the runtime
 * already provided is dropped — never double-published (T-08-18).
 */
export function mergeZcodeCatalogRows(
  runtimeRows: readonly AgentSessionSlashCommand[],
  hostRows: readonly AgentSessionSlashCommand[]
): AgentSessionSlashCommand[] {
  const provided = new Set(runtimeRows.map((row) => row.name))
  return [...runtimeRows, ...hostRows.filter((row) => !provided.has(row.name))]
}

/**
 * The seam merge `requestZcodeSkillCatalog` applies beside the runtime answer, keyed on the
 * workspace path its request already carries; an enumeration failure publishes the runtime
 * answer alone rather than breaking the catalog read.
 */
export async function mergeZcodeCatalogWithHostCommands(
  runtimeRows: readonly AgentSessionSlashCommand[] | null,
  workspacePath: string
): Promise<AgentSessionSlashCommand[]> {
  let hostRows: AgentSessionSlashCommand[]
  try {
    hostRows = await readZcodeHostCommandRows(workspacePath)
  } catch {
    hostRows = []
  }
  // With no runtime answer and no source present the total set is empty (A-C3-3) — no placeholder
  // rows, no error rows.
  return mergeZcodeCatalogRows(runtimeRows ?? [], hostRows)
}
