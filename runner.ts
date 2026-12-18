import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { pathToFileURL } from "node:url";

const release = "0.11.0";
export const skillDir = () => join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "floorplan", release, "skills", "floorplan");
export const digest = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
export const clean = (text: string) => stripVTControlCharacters(text).replace(/[\p{Cc}\p{Cf}]/gu, c => c === "\n" || c === "\t" ? c : "�");


async function optional<T>(read: Promise<T>): Promise<T | null> {
  try { return await read; } catch (error) { if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null; throw error; }
}

function run(file: string, args: string[], cwd: string): Promise<{ code: number; out: string; err: string }> {
  const { promise, resolve, reject } = Promise.withResolvers<{ code: number; out: string; err: string }>();
  execFile(file, args, { cwd, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }, (error, out, err) => {
    if (error && typeof error.code !== "number") { reject(error); return; }
    resolve({ code: Number(error?.code ?? 0), out, err });
  });
  return promise;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { code, out, err } = await run("git", ["--no-optional-locks", ...args], cwd);
  if (code !== 0) throw new Error(clean(err.trim()) || `git ${args[0]} exited ${code}.`);
  return out;
}

async function atomic(path: string, text: string) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, text, { flag: "wx", mode: 0o600 });
  try { await rename(tmp, path); } finally { await rm(tmp, { force: true }); }
}

const askPanel = '\n  <div id="ask">\n';

async function patchViewer(path: string, scripts: string) {
  const html = await readFile(path, "utf8");
  if (!html.includes(askPanel)) return;
  const { scriptBlocks, scriptHash } = await import(pathToFileURL(join(scripts, "assets", "page-safety.mjs")).href);
  const viewer = scriptBlocks(html).find((block: { body: string }) => /^const G = window\.FLOORPLAN;$/m.test(block.body));
  const policy = html.match(/<meta http-equiv="Content-Security-Policy" data-floorplan-policy="local" content="[^"]*">/);
  const hash = viewer && scriptHash(viewer.body);
  if (!viewer || !policy || !policy[0].includes(hash)) throw new Error("Could not identify the original Floorplan viewer script in its content security policy.");
  // --agent none still boots Ask, while exported mode changes unrelated map controls.
  const body = viewer.body
    .replace(/^    EXPORTED \? \(HOST_ASK \? \{ label: 'Ask about this.*\n/gm, "")
    .replace(/^    \+ \(EXPORTED \? \(G\.flows\.length .*?\n    \+ `<div class="r new" data-new>.*$/m,
      `    + (G.flows.length ? '' : '<div class="r" style="cursor:default"><span>No flows in this map.</span></div>');`)
    .replace(/^if \(!EXPORTED\) detectEngine\(\);\n/m, "");
  // Rehash only the changed, previously authorized script; leave the rest of the policy intact.
  const patched = html.slice(0, viewer.open) + body + html.slice(viewer.end);
  await atomic(path, patched
    .replace(policy[0], policy[0].replace(hash, scriptHash(body)))
    .replace(askPanel, '\n  <div id="ask" style="display:none">\n'));
}

type Status = { state: "none" | "unbuilt" | "map" | "blueprint" | "blueprint-started" | "unknown"; legacy?: boolean; text: string; error?: string };
type Build = { files: { total: number; unassigned: number }; unassignedByDirectory: { dir: string; files: number }[]; links: { total: number }; descriptions: { review: number }; warnings: string[] };
type Scan = { summary: string };
type Refresh = { build: Build; changes: { files: { new: number; edited: number; moved: number; deleted: number } }; next: { code: string; text: string }[] };
export type Citation = { path: string; start: number; end: number; note: string };
export type Evidence = Citation & { digest: string; excerpt?: { start: number; end: number; digest: string } };
export type Proposal = { architecture: Record<string, unknown>; evidence: Evidence[]; unread?: Citation[] };
type SavedProposal = Omit<Proposal, "architecture"> & { base: string | null; candidate: string; head: string; preview?: string };

type ReadRange = { digest: string; start: number; end: number; raw: string[] };
const location = ({ path, start, end }: Citation) => `${path}:${start}-${end}`;

export function resolveCitation(citation: Citation, reads: readonly ReadRange[], inherited: readonly Evidence[]): Evidence | undefined {
  const { path, start, end } = citation;
  if (end < start) return;
  const snapshots = new Map<string, ReadRange[]>();
  for (const range of reads) {
    if (range.end < start || range.start > end) continue;
    const ranges = snapshots.get(range.digest);
    if (ranges) ranges.push(range);
    else snapshots.set(range.digest, [range]);
  }
  for (const [snapshot, ranges] of snapshots) {
    ranges.sort((a, b) => a.start - b.start);
    const lines: string[] = [];
    let next = start;
    for (const range of ranges) {
      if (range.start > next) break;
      if (range.end < next) continue;
      const last = Math.min(end, range.end);
      lines.push(...range.raw.slice(next - range.start, last - range.start + 1));
      next = last + 1;
      if (next > end) return { ...citation, digest: snapshot, excerpt: { start, end, digest: digest(lines.join("\n")) } };
    }
  }
  const scout = inherited.find(r => r.path === path && r.start <= start && r.end >= end);
  if (scout) return { ...citation, digest: scout.digest, excerpt: scout.excerpt };
}

function buildSummary(build: Build) {
  const { total, unassigned } = build.files;
  const lines = [`${total} mapped files · ${build.links.total} links · ${unassigned} unassigned`];
  if (unassigned) lines.push(`Unassigned: ${build.unassignedByDirectory.slice(0, 8).map(row => `${row.dir} (${row.files})`).join(", ")}`);
  if (build.descriptions.review) lines.push(`${build.descriptions.review} existing descriptions flagged for review.`);
  if (build.warnings.length) lines.push(...build.warnings.slice(0, 5).map(w => `Warning: ${w}`));
  if (build.warnings.length > 5) lines.push(`${build.warnings.length - 5} more build warnings.`);
  return lines.join("\n");
}

export class Floorplan {
  readonly dir: string;
  readonly cache: string;
  readonly preview: string;
  readonly architecture: string;
  readonly candidate: string;
  readonly #receipt: string;

  private constructor(readonly root: string, readonly scripts = skillDir()) {
    this.dir = join(root, "floorplan");
    this.cache = join(this.dir, ".cache");
    this.preview = join(this.dir, "index.html");
    this.architecture = join(this.dir, "architecture.json");
    this.candidate = join(this.dir, "architecture.proposed.json");
    this.#receipt = join(this.cache, "omp-proposal.json");
  }

  static async open(cwd: string) {
    let root: string;
    try { root = await realpath((await git(cwd, "rev-parse", "--show-toplevel")).trimEnd()); }
    catch { throw new Error("Open OMP in a Git worktree to use Floorplan."); }
    const map = new Floorplan(root);
    await map.#checkDirectory();
    return map;
  }

  async #checkDirectory() {
    const dir = await optional(lstat(this.dir));
    if (!dir) return;
    if (!dir.isDirectory()) throw new Error("floorplan/ must be a real directory in this worktree.");
    const entries = await readdir(this.dir, { recursive: true, withFileTypes: true });
    if (entries.some(entry => !entry.isFile() && !entry.isDirectory())) throw new Error("floorplan/ contains a symlink or special file; refusing to use it.");
    if (entries.length && !(await Promise.all(["architecture.json", "graph.json", "plan.json", ".cache"].map(name => optional(lstat(join(this.dir, name)))))).some(Boolean)) {
      throw new Error("floorplan/ exists but is not a Floorplan map; refusing to overwrite it.");
    }
  }

  async locked<T>(work: () => Promise<T>): Promise<T> {
    const tracked = await git(this.root, "ls-files", "-z", "--", "floorplan/");
    if (tracked) throw new Error("floorplan/ contains tracked files; this extension only writes private, untracked maps.");
    await this.#checkDirectory();
    await mkdir(this.cache, { recursive: true });
    const lock = join(this.cache, "omp.lock");
    try { await mkdir(lock); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      throw new Error(`Floorplan is locked by another command. If no command is running, remove the empty ${lock} directory.`);
    }
    try {
      await writeFile(join(this.dir, ".gitignore"), "# Floorplan keeps its map out of git: this ignores everything in this folder, this file included.\n*\n", { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        await rmdir(lock);
        throw error;
      }
    }
    try { return await work(); } finally { await rmdir(lock); }
  }

  async #step<T>(name: "status" | "scan" | "build" | "refresh", ...flags: string[]): Promise<T> {
    const script = join(this.scripts, "scripts", `${name}.mjs`);
    if (!(await optional(lstat(script)))) throw new Error(`Pinned Floorplan ${release} is missing at ${this.scripts}.`);
    const { code, out, err } = await run("node", [script, this.root, "--unattended", "--json", "--agent", "none", ...flags], this.root);
    let json;
    try { json = JSON.parse(out); } catch { throw new Error(`Floorplan ${name} returned no JSON (exit ${code}). ${clean(err.trim()).slice(0, 1200)}`); }
    if (json?.schema !== `floorplan/${name}-result@1` || typeof json.ok !== "boolean") throw new Error(`Unexpected Floorplan ${name} result schema.`);
    if (code || !json.ok) {
      const messages = [json.errors, json.build?.errors].flatMap(items => Array.isArray(items) ? items.filter(x => typeof x === "string") : []);
      throw new Error(`Floorplan ${name} failed: ${clean((messages.length ? messages.join("\n") : err.trim() || `exit ${code}`).slice(0, 3500))}`);
    }
    return json as T;
  }

  #status() { return this.#step<Status>("status"); }
  scan() { return this.#step<Scan>("scan"); }
  #head() { return git(this.root, "rev-parse", "HEAD").then(out => out.trim()); }

  async status() {
    const result = await this.#status();
    const text = result.text.split("\n").filter(line => !line.startsWith("A map exists:") && !line.startsWith("(a map from before the rename"));
    if (result.legacy) text.push("Legacy show-code/ map; not migrated by this extension.");
    if (result.state === "map" && !result.legacy) {
      const graph = JSON.parse(await readFile(join(this.dir, "graph.json"), "utf8"));
      const bases = (graph.meta.repos as { path: string; head?: string }[]).filter(repo => repo.head).map(repo => `${repo.path}: ${repo.head!.slice(0, 12)}`);
      if (bases.length) text.push(`Mapped commits: ${bases.join(" · ")}`);
      text.push(`Preview: ${this.preview}`);
      text.push("Uncommitted counts describe the current checkout, not a diff against the map.");
    } else if (result.state === "none") text.push("Start with /floorplan draft <focus> or provide floorplan/architecture.json.");
    if (await optional(lstat(this.#receipt))) text.push("A proposal is pending: /floorplan review");
    return clean(text.join("\n"));
  }

  async openPreview(draft = false) {
    const proposal = draft ? await this.#proposal() : null;
    const preview = proposal ? this.#draftPreview(proposal.receipt) : this.preview;
    if (!preview || !(await optional(lstat(preview)))) {
      throw new Error(draft ? "No draft map. Use /floorplan draft --map <focus>." : "No built map here. Run /floorplan build or /floorplan draft <focus> first.");
    }
    if ((await readFile(preview, "utf8")).includes(askPanel)) {
      await this.locked(() => patchViewer(preview, this.scripts));
    }
    const conflict = proposal && await this.#inputConflict(proposal.receipt);
    const unverified = proposal?.receipt.unread?.length ? "\nUnverified draft: Apply is blocked. Use /floorplan review to see unread citations." : "";
    return `${preview}\nIn Orca, open this HTML file → Open Preview to the Side.${conflict ? `\nStale draft: ${conflict}` : ""}${unverified}`;
  }

  #draftPreview(receipt: SavedProposal) {
    if (!receipt.preview) return null;
    if (!/^omp-preview-[0-9a-f-]{36}$/.test(receipt.preview)) throw new Error("Invalid draft preview location.");
    return join(this.cache, receipt.preview, "index.html");
  }

  async #codeMap() {
    const status = await this.#status();
    if (status.legacy) throw new Error("Legacy show-code/ map; migrate it explicitly before using this extension.");
    if (["blueprint", "blueprint-started", "unknown"].includes(status.state)) throw new Error(`Expected a code map; found ${status.state}. ${status.error ?? ""}`.trim());
    return status.state;
  }

  async build() {
    if (await this.#codeMap() === "none") throw new Error("No architecture seed. Run /floorplan draft <focus> first or provide floorplan/architecture.json.");
    await this.scan();
    return this.#buildMap();
  }

  async #buildMap() {
    const build = await this.#step<Build>("build");
    await patchViewer(this.preview, this.scripts);
    return `${buildSummary(build)}\nPreview: ${this.preview}`;
  }

  async refresh() {
    const state = await this.#codeMap();
    if (state !== "map") throw new Error(state === "unbuilt" ? "Build the seed first with /floorplan build." : "No map to refresh. Run /floorplan draft <focus> first.");
    const result = await this.#step<Refresh>("refresh");
    await patchViewer(this.preview, this.scripts);
    const files = result.changes.files;
    const next = result.next.flatMap(item => {
      switch (item.code) {
        case "assign_new_files": return ["Unassigned files: adjust the seed or run /floorplan draft <focus>."];
        case "describe": return [];
        case "review_structure": return ["Large change: recheck subsystem summaries and flows."];
        case "recent_work": return [];
        default: throw new Error(`Unhandled Floorplan refresh action: ${item.code}. ${clean(item.text)}`);
      }
    });
    return [`Refreshed: ${files.new} new · ${files.edited} edited · ${files.moved} moved · ${files.deleted} deleted files`, buildSummary(result.build), ...next, `Preview: ${this.preview}`].join("\n");
  }

  async #base() {
    const raw = await optional(readFile(this.architecture));
    return raw === null ? null : digest(raw);
  }

  async draft(create: (summary: string, base: string | null) => Promise<Proposal>, preview = false, signal?: AbortSignal) {
    signal?.throwIfAborted();
    await this.#codeMap();
    const head = await this.#head();
    const base = await this.#base();
    const { summary } = await this.scan();
    signal?.throwIfAborted();
    const proposal = await create(summary, await optional(readFile(this.architecture, "utf8")));
    signal?.throwIfAborted();
    const content = JSON.stringify(proposal.architecture, null, 2) + "\n";
    const receipt: SavedProposal = { base, candidate: digest(content), head, evidence: proposal.evidence, unread: proposal.unread };
    const old = await optional(readFile(this.#receipt, "utf8"));
    const oldPreview = old ? this.#draftPreview(JSON.parse(old)) : null;
    const temp = join(this.cache, `omp-draft-${randomUUID()}.json`);
    await writeFile(temp, content, { flag: "wx", mode: 0o600 });
    const output = preview ? join(this.cache, receipt.preview = `omp-preview-${randomUUID()}`) : null;
    try {
      if (output) {
        await mkdir(output);
        await this.#step<Build>("build", "--out", output, "--scan", join(this.cache, "scan.json"), "--arch", temp);
        await patchViewer(join(output, "index.html"), this.scripts);
      } else {
        await this.#step<Build>("build", "--check", "--arch", temp);
      }
      signal?.throwIfAborted();
      await rename(temp, this.candidate);
      await atomic(this.#receipt, JSON.stringify(receipt));
    } catch (error) {
      if (output) await rm(output, { recursive: true, force: true });
      throw error;
    } finally { await rm(temp, { force: true }); }
    if (oldPreview) await rm(dirname(oldPreview), { recursive: true, force: true });
  }

  async #inputConflict(receipt: SavedProposal) {
    if (receipt.head !== await this.#head() || receipt.base !== await this.#base()) return "Checkout commit or accepted architecture changed.";
    const files = new Map<string, { digest: string; lines: string[] }>();
    for (const { path, digest: expected, excerpt } of receipt.evidence) {
      let current = files.get(path);
      if (!current) {
        let bytes: Buffer;
        try { bytes = await source(this.root, path); }
        catch { return `Evidence unavailable in ${path}.`; }
        current = { digest: digest(bytes), lines: bytes.toString("utf8").split(/\r?\n/) };
        files.set(path, current);
      }
      if (current.digest === expected) continue;
      if (excerpt && excerpt.end <= current.lines.length && digest(current.lines.slice(excerpt.start - 1, excerpt.end).join("\n")) === excerpt.digest) continue;
      return `Evidence changed in ${path}${excerpt ? `:${excerpt.start}-${excerpt.end}` : ""}.`;
    }
    return null;
  }

  async #proposal() {
    const raw = await optional(readFile(this.#receipt, "utf8"));
    if (!raw) throw new Error("No pending proposal. Run /floorplan draft <focus> first.");
    const receipt: SavedProposal = JSON.parse(raw);
    const candidate = await readFile(this.candidate, "utf8");
    if (digest(candidate) !== receipt.candidate) throw new Error("Proposal changed on disk; draft it again.");
    return { candidate, receipt, revision: digest(raw) };
  }

  async review() {
    const { receipt, revision } = await this.#proposal();
    const conflict = await this.#inputConflict(receipt);
    const unread = receipt.unread ?? [];
    const before = (await optional(lstat(this.architecture))) ? this.architecture : "/dev/null";
    const { code, out, err } = await run("git", ["--no-pager", "diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-color", "--", before, this.candidate], this.root);
    if (code > 1) throw new Error(clean(err.trim()) || `Could not diff proposal (exit ${code}).`);
    const evidence = receipt.evidence.map(ref => `${location(ref)} — ${ref.note}`).join("\n");
    const preview = this.#draftPreview(receipt);
    const canApply = !conflict && !unread.length;
    const warnings = [
      ...(conflict ? [`Stale draft (saved, not applied): ${conflict} Apply is blocked until the inputs match again.`] : []),
      ...(unread.length ? [`Unverified draft (saved, not applied): Apply is blocked. These cited ranges were not fully read:\n${unread.map(location).join("\n")}`] : []),
    ];
    const next = canApply ? "/floorplan apply to accept; /floorplan discard to reject." : "/floorplan discard to reject.";
    return { revision, canApply, text: clean([...warnings, out.trimEnd() || "No changes to the architecture seed.", `Source read during draft:\n${evidence || "No citations verified."}`, ...(preview ? [`Draft preview: ${preview}`] : []), next].join("\n\n")) };
  }

  async apply(reviewed: string) {
    const { candidate, receipt, revision } = await this.#proposal();
    if (reviewed !== revision) throw new Error("A different proposal was reviewed. Run /floorplan review again.");
    if (receipt.unread?.length) throw new Error("Draft has unread citations. Proposal kept; /floorplan review to inspect it.");
    const beforeScan = await this.#inputConflict(receipt);
    if (beforeScan) throw new Error(`${beforeScan} Proposal kept; /floorplan review to inspect it.`);
    await this.scan();
    await this.#step<Build>("build", "--check", "--arch", this.candidate);
    const afterScan = await this.#inputConflict(receipt);
    if (afterScan) throw new Error(`${afterScan} Proposal kept; /floorplan review to inspect it.`);
    const previous = await optional(readFile(this.architecture, "utf8"));
    await atomic(this.architecture, candidate);
    let result;
    try { result = await this.#buildMap(); }
    catch (error) {
      if (previous === null) await rm(this.architecture);
      else await atomic(this.architecture, previous);
      throw error;
    }
    await this.discard();
    return result;
  }

  async discard() {
    const raw = await optional(readFile(this.#receipt, "utf8"));
    if (!raw) throw new Error("No pending Floorplan proposal.");
    const preview = this.#draftPreview(JSON.parse(raw));
    if (preview) await rm(dirname(preview), { recursive: true, force: true });
    await rm(this.candidate, { force: true });
    await rm(this.#receipt);
  }
}

export async function source(root: string, path: string) {
  const filename = join(root, path);
  if (!path || path.startsWith("/") || path.split("/").some(part => part === ".." || part === ".") || !filename.startsWith(`${root}/`) || await realpath(filename) !== filename) {
    throw new Error("Source must be a regular non-symlink file inside this worktree.");
  }
  const info = await lstat(filename);
  if (!info.isFile() || info.size > 256 * 1024) throw new Error("Source is not a regular text file under 256 KiB.");
  return readFile(filename);
}
