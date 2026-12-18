import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { registerFloorplan } from "./commands.ts";
import { digest, Floorplan, resolveCitation, type Proposal } from "./runner.ts";

const temp: string[] = [];
afterEach(async () => { await Promise.all(temp.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "omp floorplan "));
  temp.push(root);
  git(root, "init", "-q");
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src/app.ts"), "export const app = 1;\n");
  git(root, "add", "src");
  git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  const map = await Floorplan.open(join(root, "src"));
  const proposal = async (): Promise<Proposal> => ({
    architecture: { project: { name: "Fixture" }, audience: "developers", nodes: [{ id: "app", kind: "service", label: "Fixture app", summary: "Owns fixture behavior.", paths: ["src/**"] }] },
    evidence: [{ path: "src/app.ts", start: 1, end: 1, note: "Fixture app.", digest: digest(await readFile(join(root, "src/app.ts"))) }],
  });
  return { root, map, proposal };
}

function tui(cwd: string, draft: Parameters<typeof registerFloorplan>[1]) {
  let command!: Parameters<ExtensionAPI["registerCommand"]>[1];
  const messages: string[] = [], notices: string[] = [];
  const widgets: (string[] | undefined)[] = [];
  let keyHandler: ((key: string) => unknown) | undefined;
  let approve = false;
  registerFloorplan({
    registerCommand: (_name: string, value: typeof command) => { command = value; },
    sendMessage: ({ content }: { content: string }) => messages.push(content),
    getThinkingLevel: () => "high",
  } as unknown as ExtensionAPI, draft, () => 0);
  const ctx = {
    cwd, isIdle: () => true, hasUI: true,
    setInterval, clearTimer: clearInterval,
    ui: {
      theme: {
        fg: (tone: string, text: string) => `<${tone}>${text}</${tone}>`,
        symbols: { spinnerFrames: ["⠋", "⠙"], symbol: () => "!" },
      },
      notify: (message: string) => notices.push(message),
      confirm: async () => approve,
      setWidget: (_key: string, rows: string[] | undefined) => widgets.push(rows),
      onTerminalInput: (handler: typeof keyHandler) => { keyHandler = handler; return () => { keyHandler = undefined; }; },
    },
  } as unknown as ExtensionCommandContext;
  return { command, messages, notices, widgets, press: (key: string) => keyHandler?.(key), approve: () => { approve = true; }, run: (args: string) => command.handler(args, ctx) };
}

test("manual workflow reviews and confirms before writing, then refreshes without a model", async () => {
  const { root, map, proposal } = await fixture();
  const draftCalls: string[] = [];
  const ui = tui(join(root, "src"), async (_map, _ctx, focus) => { draftCalls.push(focus); return proposal(); });
  await ui.run("status");
  expect(ui.messages.at(-1)).toContain("no floorplan here yet");
  expect(await Bun.file(map.dir).exists()).toBe(false);
  await ui.run("build");
  expect(ui.notices.at(-1)).toContain("No architecture seed");
  await ui.run("draft Trace fixture startup");
  expect(ui.messages.at(-1)).toContain("+      \"label\": \"Fixture app\"");
  expect(ui.messages.at(-1)).toContain("src/app.ts:1-1");
  expect(await Bun.file(map.architecture).exists()).toBe(false);
  expect(await Bun.file(map.preview).exists()).toBe(false);
  await ui.run("apply");
  expect(await Bun.file(map.architecture).exists()).toBe(false);
  const second = tui(root, async () => { throw new Error("Refresh must not draft"); });
  second.approve();
  await second.run("apply");
  expect(second.notices.at(-1)).toContain("Review the proposal in this session first");
  await second.run("review");
  await second.run("apply");
  expect(second.messages.at(-1)).toContain("1 mapped files");
  expect(JSON.parse(await readFile(join(map.dir, "graph.json"), "utf8")).meta.agent).toBe("none");
  expect(await Bun.file(map.preview).exists()).toBe(true);
  expect(await Bun.file(map.candidate).exists()).toBe(false);
  await writeFile(join(root, "src/app.ts"), "export const app = 2;\n");
  await writeFile(join(root, "stray.ts"), "export const extra = true;\n");
  const prior = await readFile(map.architecture, "utf8");
  await second.run("refresh");
  expect(second.messages.at(-1)).toContain("1 new · 1 edited");
  expect(second.messages.at(-1)).toContain("1 unassigned");
  expect(await readFile(map.architecture, "utf8")).toBe(prior);
  await second.run("build");
  expect(second.messages.at(-1)).toContain("2 mapped files");
  expect(await readFile(map.architecture, "utf8")).toBe(prior);
  await second.run("preview");
  expect(second.messages.at(-1)).toContain(map.preview);
  await second.run("status");
  expect(second.messages.at(-1)).toContain(git(root, "rev-parse", "HEAD").slice(0, 12));
  expect(git(root, "status", "--porcelain")).not.toContain("floorplan");
  expect(draftCalls).toEqual(["Trace fixture startup"]);
}, 15_000);

test("invalid or stale proposals cannot replace the map; discard leaves the seed alone", async () => {
  const { root, map, proposal } = await fixture();
  await expect(map.locked(() => map.draft(async () => ({ ...await proposal(), architecture: { project: { name: "Bad" }, nodes: [{ id: "x", kind: "unknown" }] } })))).rejects.toThrow("Floorplan build failed");
  expect(await Bun.file(map.candidate).exists()).toBe(false);
  await map.locked(() => map.draft(proposal));
  const reviewed = await map.review();
  await writeFile(join(root, "src/app.ts"), "export const app = 3;\n");
  await expect(map.locked(() => map.apply(reviewed.revision))).rejects.toThrow("Evidence changed in src/app.ts");
  await map.locked(() => map.discard());
  expect(await Bun.file(map.architecture).exists()).toBe(false);
  expect(await Bun.file(map.candidate).exists()).toBe(false);
}, 15_000);

test("edits outside the cited lines do not invalidate a draft", async () => {
  const { root, map, proposal } = await fixture();
  await map.locked(() => map.draft(async () => {
    const draft = await proposal();
    draft.evidence[0].excerpt = { start: 1, end: 1, digest: digest("export const app = 1;") };
    await writeFile(join(root, "src/app.ts"), "export const app = 1;\nexport const extra = true;\n");
    return draft;
  }, true));
  const reviewed = await map.review();
  expect(reviewed.canApply).toBe(true);
  await map.locked(() => map.apply(reviewed.revision));
  expect(await Bun.file(map.preview).exists()).toBe(true);
}, 15_000);

test("changed cited lines preserve the draft preview but block draft-apply", async () => {
  const { root, map, proposal } = await fixture();
  const ui = tui(root, async () => {
    const draft = await proposal();
    draft.evidence[0].excerpt = { start: 1, end: 1, digest: digest("export const app = 1;") };
    await writeFile(join(root, "src/app.ts"), "export const app = 2;\n");
    return draft;
  });
  ui.approve();
  await ui.run("draft-apply --map");
  expect(ui.messages.at(-1)).toContain("Stale draft (saved, not applied): Evidence changed in src/app.ts:1-1.");
  expect(await Bun.file(map.architecture).exists()).toBe(false);
  await ui.run("preview --draft");
  const preview = ui.messages.at(-1)!;
  expect(preview).toContain("Stale draft:");
  expect(await Bun.file(preview.split("\n")[0]).exists()).toBe(true);
  await ui.run("apply");
  expect(ui.notices.at(-1)).toContain("Proposal kept");
  await writeFile(join(root, "src/app.ts"), "export const app = 1;\n");
  await ui.run("review");
  expect(ui.messages.at(-1)).not.toContain("Stale draft");
  await ui.run("apply");
  expect(await Bun.file(map.preview).exists()).toBe(true);
}, 15_000);

test("citations can span adjacent reads but not gaps or different snapshots", () => {
  const citation = { path: "src/app.ts", start: 63, end: 66, note: "Request dispatch." };
  const left = { digest: "original", start: 62, end: 64, raw: ["prefix", "63", "64"] };
  const right = { digest: "original", start: 65, end: 67, raw: ["65", "66", "suffix"] };
  expect(resolveCitation(citation, [right, left], [])?.excerpt?.digest).toBe(digest("63\n64\n65\n66"));
  expect(resolveCitation(citation, [left, { ...right, start: 66, raw: ["66", "suffix"] }], [])).toBeUndefined();
  expect(resolveCitation(citation, [left, { ...right, digest: "edited" }], [])).toBeUndefined();
  expect(resolveCitation({ ...citation, end: 62 }, [left], [])).toBeUndefined();
});

test("an unread citation preserves the preview without making it applicable", async () => {
  const { root, map, proposal } = await fixture();
  const unread = [{ path: "src/app.ts", start: 63, end: 88, note: "Not verified." }];
  const ui = tui(root, async () => ({ ...await proposal(), unread }));
  ui.approve();
  await ui.run("draft-apply --map");
  expect(ui.messages.at(-1)).toContain("cited ranges were not fully read:\nsrc/app.ts:63-88");
  expect(await Bun.file(map.architecture).exists()).toBe(false);
  await ui.run("preview --draft");
  const preview = ui.messages.at(-1)!;
  expect(preview).toContain("Unverified draft:");
  expect(await Bun.file(preview.split("\n")[0]).exists()).toBe(true);
  await ui.run("apply");
  expect(ui.notices.at(-1)).toContain("Draft has unread citations");
  expect(await Bun.file(map.candidate).exists()).toBe(true);
}, 15_000);

test("command completions cover every operation and leave draft prose alone", async () => {
  const ui = tui("/", async () => { throw new Error("Autocomplete must not draft"); });
  const complete = ui.command.getArgumentCompletions!;
  expect(complete("")?.map(item => item.label)).toEqual(["status", "build", "refresh", "draft", "draft-apply", "review", "apply", "discard", "preview", "help"]);
  expect(complete("")?.filter(item => item.description?.startsWith("(Model)")).map(item => item.label)).toEqual(["draft", "draft-apply"]);
  expect(complete("re")?.map(item => item.value)).toEqual(["refresh", "review"]);
  expect(complete("  dr")?.map(item => item.value)).toEqual(["draft ", "draft-apply "]);
  expect(complete("draft --no-scout --m")?.map(item => item.value)).toEqual(["draft --no-scout --map "]);
  expect(complete("draft-apply --n")?.[0]?.description).toContain("Skip the two @smol scouts");
  expect(complete("preview --d")?.[0]?.value).toBe("preview --draft");
  expect(complete("draft --no-scout --no-scout ")).toBeNull();
  expect(complete("draft Android")).toBeNull();
  expect(complete("nope")).toBeNull();
  await ui.run("refresh invalid");
  expect(ui.notices.at(-1)).toContain("Unknown Floorplan arguments");
  await ui.run("help");
  expect(ui.messages.at(-1)).toContain("No prompt needed");
  expect(ui.messages.at(-1)).toContain("draft-apply [--map] [--no-scout] [focus] — (Model)");
  expect(ui.messages.at(-1)).toContain("/floorplan apply — Confirm");
});

test("excludes competing writers and refuses symlinked output", async () => {
  const { root, map } = await fixture();
  await map.locked(async () => {
    await expect(map.locked(() => map.build())).rejects.toThrow("locked by another command");
  });
  await symlink(join(root, "src/app.ts"), map.architecture);
  await expect(Floorplan.open(root)).rejects.toThrow("symlink or special file");
  expect(await readFile(join(root, "src/app.ts"), "utf8")).toBe("export const app = 1;\n");
});

test("draft --map renders an isolated proposal, and replacing or discarding it cleans up the preview", async () => {
  const { root, map, proposal } = await fixture();
  const inputs: [string, boolean][] = [];
  const baseline = await proposal();
  await mkdir(map.dir);
  await writeFile(map.architecture, JSON.stringify(baseline.architecture));
  await map.locked(() => map.build());
  const accepted = await readFile(map.architecture);
  const acceptedHtml = digest(await readFile(map.preview));
  const ui = tui(root, async (_map, _ctx, focus, _summary, _base, scout) => {
    inputs.push([focus, scout]);
    return { ...baseline, architecture: { ...baseline.architecture, project: { name: "Separate proposal" } } };
  });
  await ui.run("draft --bogus audit");
  expect(ui.notices.at(-1)).toContain("Unknown or repeated Floorplan draft option: --bogus");
  await ui.run("draft --map");
  expect(inputs).toEqual([["", true]]);
  await ui.run("preview --draft");
  const first = ui.messages.at(-1)!.split("\n")[0];
  expect(await readFile(first, "utf8")).toContain("Separate proposal");
  expect(await readFile(map.architecture)).toEqual(accepted);
  expect(digest(await readFile(map.preview))).toBe(acceptedHtml);
  await ui.run("draft --no-scout --map second");
  expect(inputs).toEqual([["", true], ["second", false]]);
  expect(await Bun.file(first).exists()).toBe(false);
  await ui.run("preview --draft");
  const second = ui.messages.at(-1)!.split("\n")[0];
  expect(await Bun.file(second).exists()).toBe(true);
  await ui.run("discard");
  expect(await Bun.file(second).exists()).toBe(false);
  expect(digest(await readFile(map.preview))).toBe(acceptedHtml);
}, 15_000);

test("draft-apply leaves the proposal pending on cancel and builds on confirmation", async () => {
  const { root, map, proposal } = await fixture();
  const ui = tui(root, proposal);
  await ui.run("draft-apply --map");
  expect(ui.messages.at(-1)).toContain("Draft preview:");
  expect(await Bun.file(map.architecture).exists()).toBe(false);
  expect(await Bun.file(map.candidate).exists()).toBe(true);
  ui.approve();
  await ui.run("draft-apply inspect");
  expect(ui.messages.at(-1)).toContain("1 mapped files");
  expect(await Bun.file(map.preview).exists()).toBe(true);
  expect(await Bun.file(map.candidate).exists()).toBe(false);
}, 15_000);

test("draft shows progress and Escape preserves the prior proposal", async () => {
  const { root, map, proposal } = await fixture();
  await map.locked(() => map.draft(proposal, true));
  const candidate = await readFile(map.candidate, "utf8");
  const preview = await map.openPreview(true);
  const ready = Promise.withResolvers<void>();
  const ui = tui(root, async (_map, _ctx, _focus, _summary, _base, _scout, runtime) => {
    expect(runtime.thinking).toBe("high");
    runtime.progress("Scouting 0/2");
    ready.resolve();
    await new Promise<void>(resolve => runtime.signal.addEventListener("abort", () => resolve(), { once: true }));
    const next = await proposal();
    return { ...next, architecture: { ...next.architecture, project: { name: "Cancelled replacement" } } };
  });
  const running = ui.run("draft --map");
  await ready.promise;
  const bar = ui.widgets.at(-1);
  expect(bar).toHaveLength(1);
  expect(bar?.[0]).toMatch(/^<accent>⠋ Floorplan<\/accent>  <text>Scouting 0\/2<\/text><muted>  ·  \d+s · Esc to cancel<\/muted>$/);
  expect(ui.press("\x1b")).toEqual({ consume: true });
  expect(ui.widgets.at(-1)?.[0]).toContain("<warning>! Floorplan</warning>");
  await running;
  expect(ui.notices.at(-1)).toContain("Floorplan draft cancelled");
  expect(ui.widgets.at(-1)).toBeUndefined();
  expect(ui.press("\x1b")).toBeUndefined();
  expect(await readFile(map.candidate, "utf8")).toBe(candidate);
  expect(await map.openPreview(true)).toBe(preview);
  expect(await Bun.file(map.architecture).exists()).toBe(false);
}, 15_000);
