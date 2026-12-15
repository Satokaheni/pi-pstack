import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	hyperlink,
	matchesKey,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { shortModel } from "./models.ts";
import { leftText, runLeft, type TimeLeft, Timings } from "./estimate.ts";
import type { SubagentManager, SubagentRun } from "./runner.ts";

export type TodoStatus = "pending" | "in_progress" | "completed";
export interface TodoItem {
	content: string;
	status: TodoStatus;
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const MAX_ROWS = 8;
const MAX_TODOS = 6;
/** Below this many terminal columns the side panel would crowd the chat, so the dashboard sits above the input. */
const SIDE_MIN_COLUMNS = 110;

/**
 * `tabs` puts a Chat / Agents tab bar on the top line and the dashboard on its own screen;
 * `side` pins the dashboard to the top right of the terminal; `above` draws it as rows over the input.
 */
export type DashboardLayout = "tabs" | "side" | "above";
export const DASHBOARD_LAYOUTS: readonly DashboardLayout[] = ["tabs", "side", "above"];
/** The key that switches between the Chat and Agents tabs. Pi binds nothing to it. */
export const AGENTS_KEY = "alt+a";

/** What the dashboard shows of the orchestrator's epic: built by index.ts, so this file knows nothing of epic state. */
export interface EpicView {
	/** `checkout-flow · wave 2/3 · ~1–2 h left`. Absent while there is no epic. */
	line?: string;
	/** One entry per story, in epic order. `detail` is `wave 2 · code review 2/3 · ~15–25 min left` or `waiting on merge #12, #14`. */
	stories: { id: string; title: string; detail: string; stuck: boolean }[];
	auto: boolean;
	orchestrator: boolean;
	/** `container epic · isolated: docker`: the epic's mode and the session's isolation status; the status alone with no epic. */
	isolation: string;
	/** Another Pi window drives the epic: this one only shows it. */
	readOnly?: boolean;
}

export const READ_ONLY_TAG = "(read-only: driven by another Pi window)";
/** On a running run that restarts at its next safe break to pick up new skills and agent files. */
const REFRESH_PENDING = "refresh pending";

/** Says how long a running run still takes. */
export type LeftOf = (run: SubagentRun) => TimeLeft | undefined;
const NO_HISTORY = new Timings(undefined);
/** Without earlier runs to go by. */
const ownPace: LeftOf = (run) => runLeft(run, NO_HISTORY, Date.now());

/** One line of text: newlines and tabs from model-written titles must not break a row. */
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

export function defaultLayout(): DashboardLayout {
	const wanted = process.env.PSTACK_DASHBOARD?.trim().toLowerCase();
	return DASHBOARD_LAYOUTS.find((layout) => layout === wanted) ?? "tabs";
}

export function formatCost(cost: number): string {
	return cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`;
}

export function formatElapsed(ms: number): string {
	const seconds = Math.floor(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

function fit(text: string, width: number): string {
	const clipped = truncateToWidth(text, Math.max(0, width), "…");
	return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

export class Dashboard implements Component {
	private cache?: { width: number; lines: string[] };

	constructor(
		private readonly theme: Theme,
		private readonly manager: SubagentManager,
		private readonly todos: () => TodoItem[],
		private readonly left: LeftOf = ownPace,
	) {}

	invalidate(): void {
		this.cache = undefined;
	}

	render(width: number): string[] {
		if (this.cache?.width === width) return this.cache.lines;
		const lines = [...this.renderAgents(width), ...this.renderTodos(width)];
		this.cache = { width, lines };
		return lines;
	}

	private renderAgents(width: number): string[] {
		const runs = this.manager.runs.slice(-MAX_ROWS);
		if (runs.length === 0) return [];
		const t = this.theme;
		const title = ` ${agentsTitle(this.manager, t)} `;
		const rule = t.fg("borderMuted", "─".repeat(Math.max(0, width - visibleWidth(title) - 2)));
		const lines = [truncateToWidth(`${t.fg("borderMuted", "──")}${t.fg("accent", title)}${rule}`, width)];
		const labelWidth = Math.min(26, Math.max(10, ...runs.map((run) => visibleWidth(run.label) + 1)));
		for (const run of runs) lines.push(this.renderRow(run, width, labelWidth));
		return lines;
	}

	private renderRow(run: SubagentRun, width: number, labelWidth: number): string {
		const t = this.theme;
		const icon = statusIcon(run, t);
		const label = run.status === "running" ? t.bold(run.label) : run.label;
		const left = `${icon} ${fit(label, labelWidth)} `;
		const progress = this.progress(run);
		// Room for the playbook and its bar.
		const right = runFacts(run, this.left, "  ", width - visibleWidth(left) - 2 - Math.min(24, visibleWidth(progress)));
		const middleWidth = width - visibleWidth(left) - visibleWidth(right) - 2;
		const middle = fit(progress, middleWidth);
		return truncateToWidth(`${left}${middle}  ${t.fg("dim", right)}`, width);
	}

	private progress(run: SubagentRun): string {
		return rowProgress(run, this.theme);
	}

	private renderTodos(width: number): string[] {
		const items = openTodos(this.todos());
		if (!items) return [];
		const t = this.theme;
		const title = ` ${todosTitle(items)} `;
		const lines = [
			truncateToWidth(
				`${t.fg("borderMuted", "──")}${t.fg("accent", title)}${t.fg("borderMuted", "─".repeat(Math.max(0, width - visibleWidth(title) - 2)))}`,
				width,
			),
		];
		for (const item of todoWindow(items)) lines.push(truncateToWidth(todoLine(item, t), width));
		return lines;
	}
}

function statusIcon(run: SubagentRun, t: Theme): string {
	return {
		running: t.fg("accent", SPINNER[Math.floor(Date.now() / 100) % SPINNER.length]),
		done: t.fg("success", "✓"),
		failed: t.fg("error", "✗"),
		stopped: t.fg("warning", "■"),
	}[run.status];
}

/** The run's model, elapsed time, time left and cost, as far as they fit in `room`: the cost matters most, then the time left. */
function runFacts(run: SubagentRun, left: LeftOf, separator: string, room: number): string {
	const time = left(run);
	const facts = [shortModel(run.model, run.thinking), formatElapsed((run.endedAt ?? Date.now()) - run.startedAt), leftText(time) ?? "", run.cost ? formatCost(run.cost) : ""];
	const shown = ["", "", "", ""];
	const line = () => shown.filter(Boolean).join(separator);
	const put = (at: number, text: string): boolean => {
		shown[at] = text;
		if (visibleWidth(line()) <= room) return true;
		shown[at] = "";
		return false;
	};
	put(3, facts[3]);
	if (!put(2, facts[2]) && time === "overdue") put(2, "overdue");
	if (put(1, facts[1])) put(0, facts[0]);
	return line();
}

/** Why the time left changed a lot, as the agent put it. */
function changeNote(run: SubagentRun, t: Theme): string {
	const estimate = run.status === "running" ? run.estimates?.at(-1) : undefined;
	return estimate?.note ? t.fg("warning", `${estimate.trend === "up" ? "↑" : "↓"} ${estimate.note}`) : "";
}

function agentsTitle(manager: SubagentManager, t: Theme, name = "pstack agents"): string {
	const running = manager.running().length;
	const ready = manager.runs.filter((run) => run.status === "done" && hasOpenPr(run)).length;
	const cost = manager.runs.reduce((sum, run) => sum + run.cost, 0);
	const facts = [
		running ? `${running} running` : "idle",
		ready ? t.fg("success", `${ready} PR ready`) : "",
		cost ? formatCost(cost) : "",
	].filter(Boolean);
	return `${name} · ${facts.join(t.fg("borderMuted", " · "))}`;
}

/** The first non-empty line of a subagent's report, without markdown markers. */
export function reportHeadline(output: string): string {
	const line = output.split("\n").find((l) => l.trim()) ?? "";
	return line
		.replace(/^\s*(#{1,6}\s+|[-*+>]\s+|\d+[.)]\s+)/, "")
		.replace(/\*\*|__|`/g, "")
		.trim();
}

/** The PR link as clickable text (OSC 8): Pi opens it on click in fullscreen mode, other terminals on ctrl+click. */
function prLink(url: string, t: Theme, text = url.replace(/^https:\/\//, "")): string {
	return hyperlink(t.fg("mdLink", text), url);
}

/** A PR counts as open until GitHub says it was closed or merged (or when gh cannot tell). */
function hasOpenPr(run: SubagentRun): boolean {
	return Boolean(run.prUrl) && run.prState !== "closed" && run.prState !== "merged";
}

/** PR ready / PR opened while open, PR closed or PR merged once GitHub says so. */
function prLabel(run: SubagentRun, t: Theme): string {
	if (run.prState === "closed") return t.fg("warning", t.bold("PR closed"));
	if (run.prState === "merged") return t.fg("accent", t.bold("PR merged"));
	const label = run.status === "running" ? t.fg("success", "PR opened") : t.fg("success", t.bold("PR ready"));
	return run.prState === "draft" ? `${label}${t.fg("dim", " · draft")}` : label;
}

/** One line of progress. `withPr` false leaves the PR of an unfinished run to a line of its own. */
function rowProgress(run: SubagentRun, t: Theme, withPr = true): string {
	if (run.status === "done" && run.prUrl) return `${prLabel(run, t)}  ${prLink(run.prUrl, t)}`;
	if (run.status === "done") return `${t.fg("success", "done")}  ${t.fg("dim", reportHeadline(run.output))}`;
	if (run.status === "failed") return `${t.fg("error", "failed")}  ${t.fg("dim", run.error ?? "")}`;
	if (run.status === "stopped") return t.fg("warning", "stopped");

	const parts: string[] = [];
	if (run.refreshPending) parts.push(t.fg("warning", REFRESH_PENDING));
	if (run.prUrl && withPr) parts.push(hyperlink(prLabel(run, t), run.prUrl));
	if (run.step) {
		const { index, total, playbook, text } = run.step;
		if (playbook) parts.push(t.fg("muted", playbook));
		if (index && total) {
			const filled = Math.min(total, Math.max(0, index));
			const bar = t.fg("accent", "▰".repeat(filled)) + t.fg("borderMuted", "▱".repeat(total - filled));
			parts.push(`${bar} ${t.fg("muted", `${index}/${total}`)}`);
		}
		parts.push(text);
		const note = changeNote(run, t);
		if (note) parts.push(note);
		if (run.activity) parts.push(t.fg("dim", `· ${run.activity}`));
	} else {
		parts.push(t.fg("dim", run.activity ?? "starting…"));
	}
	return parts.join(" ");
}

function openTodos(items: TodoItem[]): TodoItem[] | undefined {
	return items.length === 0 || items.every((item) => item.status === "completed") ? undefined : items;
}

function todosTitle(items: TodoItem[]): string {
	return `plan · ${items.filter((item) => item.status === "completed").length}/${items.length}`;
}

function todoWindow(items: TodoItem[]): TodoItem[] {
	const firstOpen = Math.max(0, items.findIndex((item) => item.status !== "completed"));
	const start = Math.max(0, Math.min(firstOpen - 1, items.length - MAX_TODOS));
	return items.slice(start, start + MAX_TODOS);
}

function todoLine(item: TodoItem, t: Theme): string {
	if (item.status === "completed") return `${t.fg("success", "☑")} ${t.fg("dim", item.content)}`;
	if (item.status === "in_progress") return `${t.fg("accent", "◐")} ${t.bold(item.content)}`;
	return `${t.fg("dim", "☐")} ${item.content}`;
}

/** The dashboard as a boxed panel for the right edge: each subagent gets a few short lines instead of one wide row. */
export class SidePanel implements Component {
	private cache?: { width: number; lines: string[] };

	constructor(
		private readonly theme: Theme,
		private readonly manager: SubagentManager,
		private readonly todos: () => TodoItem[],
		private readonly left: LeftOf = ownPace,
	) {}

	invalidate(): void {
		this.cache = undefined;
	}

	render(width: number): string[] {
		if (this.cache?.width === width) return this.cache.lines;
		const t = this.theme;
		const inner = Math.max(8, width - 4);
		const border = (text: string) => t.fg("borderMuted", text);
		const heading = (left: string, title: string, right: string) => {
			const label = truncateToWidth(` ${title} `, Math.max(0, width - 4), "…");
			return `${border(`${left}─`)}${t.fg("accent", label)}${border(`${"─".repeat(Math.max(0, width - 3 - visibleWidth(label)))}${right}`)}`;
		};
		const row = (text: string) => `${border("│")} ${fitLine(text, inner)} ${border("│")}`;

		const lines: string[] = [];
		const runs = this.manager.runs.slice(-MAX_ROWS);
		if (runs.length > 0) {
			lines.push(heading("╭", agentsTitle(this.manager, t, "pstack"), "╮"));
			runs.forEach((run, index) => {
				if (index > 0) lines.push(row(""));
				for (const line of this.runLines(run, inner)) lines.push(row(line));
			});
		}
		const items = openTodos(this.todos());
		if (items) {
			lines.push(heading(lines.length ? "├" : "╭", todosTitle(items), lines.length ? "┤" : "╮"));
			for (const item of todoWindow(items)) lines.push(row(todoLine(item, t)));
		}
		if (lines.length) lines.push(border(`╰${"─".repeat(Math.max(0, width - 2))}╯`));
		this.cache = { width, lines };
		return lines;
	}

	private runLines(run: SubagentRun, inner: number): string[] {
		const t = this.theme;
		const label = run.status === "running" ? t.bold(run.label) : run.label;
		const lines = [`${statusIcon(run, t)} ${label}`];
		const indent = (text: string) => `  ${text}`;
		if (run.status === "running" && run.refreshPending) lines.push(indent(t.fg("warning", REFRESH_PENDING)));

		if (run.status === "done" && run.prUrl) {
			lines.push(indent(prLabel(run, t)), indent(prLink(run.prUrl, t)));
		} else if (run.status === "done") {
			lines.push(indent(`${t.fg("success", "done")} ${t.fg("dim", reportHeadline(run.output))}`));
		} else if (run.status === "failed") {
			lines.push(indent(`${t.fg("error", "failed")} ${t.fg("dim", run.error ?? "")}`));
		} else if (run.status === "stopped") {
			lines.push(indent(t.fg("warning", "stopped")));
		} else if (run.step) {
			const { index, total, playbook, text } = run.step;
			const head: string[] = [];
			if (playbook) head.push(t.fg("muted", playbook));
			if (index && total) {
				const filled = Math.min(total, Math.max(0, index));
				head.push(`${t.fg("accent", "▰".repeat(filled))}${t.fg("borderMuted", "▱".repeat(total - filled))} ${t.fg("muted", `${index}/${total}`)}`);
			}
			if (head.length) lines.push(indent(head.join(" ")));
			for (const line of wrapTextWithAnsi(text, inner - 2).slice(0, 2)) lines.push(indent(line));
			const note = changeNote(run, t);
			if (note) lines.push(indent(note));
			if (run.activity) lines.push(indent(t.fg("dim", `· ${run.activity}`)));
		} else {
			lines.push(indent(t.fg("dim", run.activity ?? "starting…")));
		}
		// A PR opened before the run finished gets its label and link on lines of their own.
		if (run.status !== "done" && run.prUrl) lines.push(indent(prLabel(run, t)), indent(prLink(run.prUrl, t)));
		lines.push(indent(t.fg("dim", runFacts(run, this.left, " · ", inner - 2))));
		return lines;
	}
}

function fitLine(text: string, width: number): string {
	return truncateToWidth(text, width, "…", true);
}

/** The one-line Chat / Agents tab bar. */
export function tabBar(manager: SubagentManager, t: Theme, active: "chat" | "agents", width: number, epic?: EpicView): string {
	const tab = (name: string, on: boolean) => (on ? t.inverse(t.bold(` ${name} `)) : t.fg("muted", ` ${name} `));
	const summary = t.fg("dim", agentsTitle(manager, t, "").replace(/^ · /, ""));
	// The tags come first so a narrow bar cuts the epic line, not them.
	const shown = epic?.line && epic.readOnly ? `${epic.line} ${READ_ONLY_TAG}` : epic?.line;
	const line = epic ? [shown, epic.isolation].filter(Boolean).join(" · ") : "";
	const tags = epic ? [epic.auto ? t.fg("warning", t.bold("AUTO")) : "", epic.orchestrator ? t.fg("accent", t.bold("ORCH")) : "", line ? t.fg("text", oneLine(line)) : ""] : [];
	const left = [tab("Chat", active === "chat"), tab("Agents", active === "agents"), ...tags.filter(Boolean), summary].join(" ");
	const hint = t.fg("dim", `${AGENTS_KEY} switch`);
	const gap = width - visibleWidth(left) - visibleWidth(hint) - 1;
	return fitLine(gap >= 1 ? `${left}${" ".repeat(gap)}${hint}` : left, width);
}

/** What the Agents tab asks its opener to do after it closes. */
export type AgentsViewResult = { report: SubagentRun } | undefined;

/** The Agents tab: every subagent with its step, branch and report, on a screen of its own. */
export class AgentsView implements Component {
	private selected: number;
	private scroll = 0;

	constructor(
		private readonly theme: Theme,
		private readonly manager: SubagentManager,
		private readonly todos: () => TodoItem[],
		private readonly height: () => number,
		private readonly close: (result: AgentsViewResult) => void,
		private readonly requestRender: () => void,
		private readonly epic: () => EpicView | undefined = () => undefined,
		private readonly left: LeftOf = ownPace,
	) {
		const runs = this.ordered(this.epic());
		const running = runs.findIndex((run) => run.status === "running");
		this.selected = running >= 0 ? running : Math.max(0, runs.length - 1);
	}

	/** The runs in the order the tab lists them: grouped by story in epic order, then the runs of no story. */
	private groups(view: EpicView | undefined): { heading?: { title: string; detail: string; stuck: boolean }; runs: SubagentRun[] }[] {
		const runs = this.manager.runs;
		if (!view || view.stories.length === 0) return [{ runs: [...runs] }];
		const known = new Set(view.stories.map((story) => story.id));
		const groups: ReturnType<AgentsView["groups"]> = view.stories.map((story) => ({
			heading: { title: oneLine(`${story.id} ${story.title}`), detail: oneLine(story.detail), stuck: story.stuck },
			runs: runs.filter((run) => run.story === story.id),
		}));
		const other = runs.filter((run) => run.story === undefined || !known.has(run.story));
		if (other.length > 0) groups.push({ heading: { title: "Other", detail: "", stuck: false }, runs: other });
		return groups;
	}

	private ordered(view: EpicView | undefined): SubagentRun[] {
		return this.groups(view).flatMap((group) => group.runs);
	}

	invalidate(): void {}

	render(width: number): string[] {
		const t = this.theme;
		const height = Math.max(4, this.height());
		const epic = this.epic();
		const runs = this.ordered(epic);
		this.selected = Math.min(this.selected, Math.max(0, runs.length - 1));

		const body: string[] = [];
		let selectedTop = 0;
		let selectedBottom = 0;
		let index = 0;
		for (const group of this.groups(epic)) {
			if (group.heading) {
				if (body.length > 0) body.push("");
				const { title, detail, stuck } = group.heading;
				const note = detail ? `  ${stuck ? t.fg("warning", detail) : t.fg("dim", detail)}` : "";
				body.push(` ${t.fg("accent", t.bold(title))}${note}`);
			}
			for (const run of group.runs) {
				if (body.length > 0 && !(group.heading && run === group.runs[0])) body.push("");
				if (index === this.selected) selectedTop = body.length;
				body.push(...this.runLines(run, index === this.selected, width));
				if (index === this.selected) selectedBottom = body.length;
				index++;
			}
		}
		if (runs.length === 0) body.push(t.fg("dim", "  No subagents yet."));
		const items = this.todos();
		if (items.length) {
			body.push("", t.fg("accent", ` ${todosTitle(items)}`));
			for (const item of items) body.push(` ${todoLine(item, t)}`);
		}

		const bodyHeight = height - 3;
		if (selectedTop < this.scroll) this.scroll = selectedTop;
		if (selectedBottom > this.scroll + bodyHeight) this.scroll = selectedBottom - bodyHeight;
		this.scroll = Math.max(0, Math.min(this.scroll, Math.max(0, body.length - bodyHeight)));
		const shown = body.slice(this.scroll, this.scroll + bodyHeight);
		while (shown.length < bodyHeight) shown.push("");

		const keys = ["↑↓ select", "enter report", "s stop", "c clear finished", `esc/${AGENTS_KEY} chat`];
		return [
			tabBar(this.manager, t, "agents", width, epic),
			t.fg("borderMuted", "─".repeat(width)),
			...shown.map((line) => fitLine(line, width)),
			fitLine(t.fg("dim", ` ${keys.join(" · ")}`), width),
		];
	}

	handleInput(data: string): void {
		const runs = this.ordered(this.epic());
		const run = runs[this.selected];
		if (matchesKey(data, "escape") || matchesKey(data, "tab") || matchesKey(data, AGENTS_KEY) || data === "q") {
			this.close(undefined);
			return;
		}
		if (matchesKey(data, "enter")) {
			if (run) this.close({ report: run });
			return;
		}
		if (matchesKey(data, "up")) this.selected = Math.max(0, this.selected - 1);
		else if (matchesKey(data, "down")) this.selected = Math.min(Math.max(0, runs.length - 1), this.selected + 1);
		else if (data === "s" && run?.status === "running") this.manager.stop(run.id);
		else if (data === "c") this.manager.clearFinished();
		else return;
		this.requestRender();
	}

	private runLines(run: SubagentRun, selected: boolean, width: number): string[] {
		const t = this.theme;
		const marker = selected ? t.fg("accent", "›") : " ";
		const label = selected ? t.fg("accent", t.bold(run.label)) : run.status === "running" ? t.bold(run.label) : run.label;
		const head = `${marker} ${statusIcon(run, t)} ${label}`;
		const facts = t.fg("dim", runFacts(run, this.left, " · ", width - visibleWidth(head) - 3));
		const gap = width - visibleWidth(head) - visibleWidth(facts) - 1;
		const lines = [gap >= 2 ? `${head}${" ".repeat(gap)}${facts}` : head];
		const indent = (text: string) => `    ${text}`;
		lines.push(indent(rowProgress(run, t, false)));
		if (run.status !== "done" && run.prUrl) lines.push(indent(`${prLabel(run, t)}  ${prLink(run.prUrl, t)}`));
		// A plain "done" row already shows the headline; a PR row shows the link there instead.
		if (run.status === "done" && run.prUrl && run.output.trim()) {
			for (const line of wrapTextWithAnsi(t.fg("dim", reportHeadline(run.output)), width - 5).slice(0, 2)) lines.push(indent(line));
		}
		const where = [run.branch ? `branch ${run.branch}` : "", run.id].filter(Boolean).join(" · ");
		lines.push(indent(t.fg("dim", where)));
		return lines;
	}
}

export function mountDashboard(
	setWidget: (factory: ((tui: TUI, theme: Theme) => Component & { dispose(): void }) | undefined) => void,
	manager: SubagentManager,
	todos: () => TodoItem[],
	layout: () => DashboardLayout,
	epic: () => EpicView | undefined = () => undefined,
	left: LeftOf = ownPace,
): { refresh(): void; openAgents(ui: ExtensionContext["ui"]): Promise<AgentsViewResult>; dispose(): void } {
	let current: { slot: Component; tui: TUI } | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let agentsOpen = false;
	let disposed = false;

	const visible = () =>
		manager.runs.length > 0 || todos().some((item) => item.status !== "completed") || epic() !== undefined;

	const stopTimer = () => {
		if (timer) clearInterval(timer);
		timer = undefined;
	};

	const ensureTimer = () => {
		if (!disposed && !timer && manager.running().length > 0) timer = setInterval(tick, 200);
	};

	const tick = () => {
		// Nothing mounted (the widget was replaced or never shown): there is nothing to redraw.
		if (!current) {
			stopTimer();
			return;
		}
		current.slot.invalidate();
		current.tui.requestRender();
		if (manager.running().length === 0 && timer) {
			clearInterval(timer);
			timer = undefined;
		}
	};

	const refresh = () => {
		if (disposed) return;
		if (!visible()) {
			if (current) {
				current = undefined;
				setWidget(undefined);
			}
			return;
		}
		if (!current) {
			setWidget((tui, theme) => {
				const rows = new Dashboard(theme, manager, todos, left);
				const panel = new SidePanel(theme, manager, todos, left);
				const onSide = (columns: number) => layout() === "side" && columns >= SIDE_MIN_COLUMNS;
				// Both overlays are non-capturing, so typing stays in the editor while they are up.
				const sideOverlay = tui.showOverlay(panel, {
					nonCapturing: true,
					anchor: "top-right",
					width: "34%",
					minWidth: 44,
					maxHeight: "70%",
					margin: { top: 1, right: 0 },
					visible: (columns) => onSide(columns),
				});
				const bar: Component = { render: (width) => [tabBar(manager, theme, "chat", width, epic())], invalidate: () => {} };
				const barOverlay = tui.showOverlay(bar, {
					nonCapturing: true,
					anchor: "top-left",
					width: "100%",
					margin: 0,
					visible: () => layout() === "tabs" && !agentsOpen,
				});
				const slot: Component & { dispose(): void } = {
					render: (width) => (layout() === "tabs" || onSide(tui.terminal.columns) ? [] : rows.render(width)),
					invalidate: () => {
						rows.invalidate();
						panel.invalidate();
					},
					dispose: () => {
						sideOverlay.hide();
						barOverlay.hide();
						if (current?.slot === slot) {
							current = undefined;
							stopTimer();
						}
					},
				};
				current = { slot, tui };
				// Pi calls this factory inside setWidget today; a host that calls it later still gets its redraw timer.
				ensureTimer();
				return slot;
			});
		}
		ensureTimer();
		tick();
	};

	const openAgents = async (ui: ExtensionContext["ui"]): Promise<AgentsViewResult> => {
		if (agentsOpen) return undefined;
		agentsOpen = true;
		try {
			return await ui.custom<AgentsViewResult>(
				(tui, theme, _keybindings, done) =>
					new AgentsView(theme, manager, todos, () => tui.terminal.rows, done, () => tui.requestRender(), epic, left),
				{ overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 } },
			);
		} finally {
			agentsOpen = false;
			current?.tui.requestRender();
		}
	};

	// The manager outlives a replaced runtime, so the replaced runtime's mount must stop listening and redrawing.
	const unsubscribe = manager.subscribe(refresh);
	const dispose = () => {
		disposed = true;
		unsubscribe();
		stopTimer();
		current = undefined;
	};

	return { refresh, openAgents, dispose };
}
