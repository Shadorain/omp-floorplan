import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { clean, Floorplan, type Proposal } from "./runner.ts";

const commands = {
  status: "Show map state, mapped commits and preview path.",
  build: "Scan and build from the accepted architecture seed, without AI.",
  refresh: "Update an existing map and flag changes, without AI.",
  draft: "(Model) Scout the worktree and propose an architecture map; focus is optional.",
  "draft-apply": "(Model) Draft, show the diff, then confirm and build in one command.",
  review: "Show the pending architecture diff and its source citations.",
  apply: "Confirm and build the proposal reviewed in this session.",
  discard: "Remove the pending proposal without changing the map.",
  preview: "Show the map path and how to open it in Orca.",
  help: "Show Floorplan usage.",
} as const;
const subcommands = Object.keys(commands) as (keyof typeof commands)[];
const draftFlags = {
  "--no-scout": "Skip the two @smol scouts; the active model still drafts.",
  "--map": "Build an isolated HTML preview of the proposal without changing the accepted map.",
} as const;
const previewFlags = { "--draft": "Show the pending draft map instead of the accepted map." } as const;
const help = `Floorplan · worktree-local architecture maps\n\nStart with /floorplan draft --map. No prompt needed: two @smol scouts and the active model draft a worktree-wide overview. Add a focus only to emphasize a specific flow. Review the preview, then /floorplan apply.\n\n${subcommands.map(name => `/floorplan ${name}${name === "draft" || name === "draft-apply" ? " [--map] [--no-scout] [focus]" : name === "preview" ? " [--draft]" : ""} — ${commands[name]}`).join("\n")}\n\n${Object.entries({ ...draftFlags, ...previewFlags }).map(([flag, description]) => `${flag} — ${description}`).join("\n")}\n\nModel commands send selected source excerpts to their configured models. Other commands run locally without a model.`;

export type DraftRuntime = {
  signal: AbortSignal;
  thinking: ThinkingLevel | undefined;
  progress(phase: string): void;
};
type Draft = (map: Floorplan, ctx: ExtensionContext, focus: string, summary: string, base: string | null, scout: boolean, runtime: DraftRuntime) => Promise<Proposal>;
type DraftOptions = { focus: string; scout: boolean; preview: boolean };

function draftOptions(input: string): DraftOptions {
  const flags = new Set<string>();
  let focus = input;
  while (focus.startsWith("--")) {
    const [flag] = focus.split(/\s+/, 1);
    focus = focus.slice(flag.length).trimStart();
    if (flag === "--") break;
    if (!Object.hasOwn(draftFlags, flag) || flags.has(flag)) throw new Error(`Unknown or repeated Floorplan draft option: ${flag}. Use /floorplan help.`);
    flags.add(flag);
  }
  return { focus, scout: !flags.has("--no-scout"), preview: flags.has("--map") };
}

export function registerFloorplan(pi: ExtensionAPI, infer: Draft, spinnerInterval: () => number) {
  const reviewed = new Map<string, string>();
  const show = (content: string) => pi.sendMessage({ customType: "omp-floorplan", content: clean(content), display: true }, { triggerTurn: false });
  async function apply(map: Floorplan, ctx: ExtensionContext) {
    const revision = reviewed.get(map.root);
    if (!revision) throw new Error("Review the proposal in this session first: /floorplan review.");
    if (!ctx.hasUI || !await ctx.ui.confirm("Apply Floorplan proposal?", `Replace the architecture seed and rebuild only ${map.dir}`)) return;
    show(await withProgress(ctx, "Applying proposal", () => map.locked(() => map.apply(revision))));
    reviewed.delete(map.root);
  }
  async function withProgress<T>(ctx: ExtensionContext, phase: string, work: (progress: DraftRuntime["progress"]) => Promise<T>, cancel?: AbortController): Promise<T> {
    if (!ctx.hasUI) return work(() => {});
    const started = performance.now();
    const interval = spinnerInterval();
    const draw = () => {
      const theme = ctx.ui.theme;
      const frames = theme.symbols.spinnerFrames;
      const elapsed = performance.now() - started;
      const index = interval > 0 && frames.length ? Math.floor(elapsed / interval) % frames.length : 0;
      const cancelling = cancel?.signal.aborted;
      const icon = cancelling ? theme.symbols.symbol("icon.warning") || "!" : frames[index] || "◌";
      const tone = cancelling ? "warning" : "accent";
      const hint = cancel && !cancelling ? " · Esc to cancel" : "";
      ctx.ui.setWidget("omp-floorplan", [
        `${theme.fg(tone, `${icon} Floorplan`)}  ${theme.fg("text", clean(phase))}${theme.fg("muted", `  ·  ${Math.floor(elapsed / 1000)}s${hint}`)}`,
      ]);
    };
    const detach = cancel ? ctx.ui.onTerminalInput(data => {
      if (!/^(?:\x1b(?:\[27(?:;1(?::1)?)?u)?|escape|esc)$/.test(data)) return;
      phase = "Cancelling";
      cancel.abort(new Error("Floorplan draft cancelled."));
      draw();
      return { consume: true };
    }) : undefined;
    const timer = ctx.setInterval(draw, interval || 1000);
    try {
      draw();
      return await work(next => {
        if (cancel?.signal.aborted) return;
        phase = next;
        draw();
      });
    } finally {
      detach?.();
      ctx.clearTimer(timer);
      ctx.ui.setWidget("omp-floorplan", undefined);
    }
  }
  async function runDraft(map: Floorplan, ctx: ExtensionContext, options: DraftOptions) {
    const cancel = new AbortController();
    try {
      await withProgress(ctx, "Scanning worktree", async progress => {
        const runtime: DraftRuntime = { signal: cancel.signal, thinking: pi.getThinkingLevel(), progress };
        await map.locked(() => map.draft(async (summary, base) => {
          cancel.signal.throwIfAborted();
          const proposal = await infer(map, ctx, options.focus, summary, base, options.scout, runtime);
          cancel.signal.throwIfAborted();
          progress(options.preview ? "Building draft preview" : "Validating proposal");
          return proposal;
        }, options.preview, cancel.signal));
      }, cancel);
      return true;
    } catch (error) {
      if (!cancel.signal.aborted) throw error;
      ctx.ui.notify("Floorplan draft cancelled. The accepted map was not changed.", "info");
      return false;
    }
  }
  pi.registerCommand("floorplan", {
    description: "Build, refresh, and review a private architecture map in this worktree.",
    getArgumentCompletions(prefix) {
      const input = prefix.trimStart();
      const boundary = input.search(/\s/);
      if (boundary < 0) {
        const items = subcommands.filter(name => name.startsWith(input)).map(name => ({ value: ["draft", "draft-apply", "preview"].includes(name) ? `${name} ` : name, label: name, description: commands[name] }));
        return items.length ? items : null;
      }
      const command = input.slice(0, boundary);
      const options = command === "preview" ? previewFlags : ["draft", "draft-apply"].includes(command) ? draftFlags : null;
      if (!options) return null;
      const words = input.slice(boundary).trimStart().split(/\s+/);
      const partial = words.pop() ?? "";
      if (new Set(words).size !== words.length || words.some(flag => !Object.hasOwn(options, flag))) return null;
      const items = Object.entries(options).filter(([flag]) => flag.startsWith(partial) && !words.includes(flag)).map(([flag, description]) => ({
        value: `${[command, ...words, flag].join(" ")}${command === "preview" ? "" : " "}`, label: flag, description,
      }));
      return items.length ? items : null;
    },
    async handler(args, ctx) {
      const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(args.trim());
      const command = match?.[1] ?? "help";
      const detail = match?.[2] ?? "";
      const drafting = command === "draft" || command === "draft-apply";
      if (!subcommands.some(name => name === command) || (detail && !drafting && !(command === "preview" && detail === "--draft"))) {
        ctx.ui.notify("Unknown Floorplan arguments. Use /floorplan help.", "error");
        return;
      }
      if (command === "help") { show(help); return; }
      try {
        const map = await Floorplan.open(ctx.cwd);
        switch (command) {
          case "status": show(await map.status()); break;
          case "preview": show(await map.openPreview(detail === "--draft")); break;
          case "build": show(await withProgress(ctx, "Building map", () => map.locked(() => map.build()))); break;
          case "refresh": show(await withProgress(ctx, "Refreshing map", () => map.locked(() => map.refresh()))); break;
          case "draft":
          case "draft-apply": {
            if (!ctx.isIdle()) throw new Error("Wait for the current OMP turn to finish before drafting.");
            if (command === "draft-apply" && !ctx.hasUI) throw new Error("Draft-apply requires an interactive confirmation. Use /floorplan draft instead.");
            const options = draftOptions(detail);
            if (options.focus.length > 2000) throw new Error("Keep the draft focus under 2,000 characters.");
            if (!await runDraft(map, ctx, options)) return;
            const proposal = await map.review();
            show(proposal.text);
            reviewed.set(map.root, proposal.revision);
            if (command === "draft-apply" && proposal.canApply) await apply(map, ctx);
            break;
          }
          case "review": {
            const proposal = await map.review();
            show(proposal.text);
            reviewed.set(map.root, proposal.revision);
            break;
          }
          case "apply": await apply(map, ctx); break;
          case "discard": {
            await map.locked(() => map.discard());
            reviewed.delete(map.root);
            show("Discarded the Floorplan proposal. The map was not changed.");
            break;
          }
        }
      } catch (error) {
        const message = clean(error instanceof Error ? error.message : String(error));
        ctx.ui.notify(message, "error");
      }
    },
  });
}
