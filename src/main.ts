import { App, FileSystemAdapter, Modal, Notice, Plugin, PluginSettingTab, Setting } from "obsidian";
import {
  RunResult,
  State,
  formatStamp,
  latestSlot,
  loadState,
  nextSlot,
  parseSlots,
  runCommit,
  runPush,
  saveState,
} from "./core";

interface Settings {
  slots: string; // "00:00, 03:00, ..." local times
  push: boolean;
  noticeOnSuccess: boolean;
}

const DEFAULTS: Settings = {
  slots: "00:00, 03:00, 06:00, 09:00, 12:00, 15:00, 18:00, 21:00",
  push: true,
  noticeOnSuccess: false,
};

const TICK_MS = 60 * 1000;
const FIRST_TICK_MS = 15 * 1000;

export default class VaultAutocommit extends Plugin {
  settings: Settings = DEFAULTS;
  private state: State = {};
  private running = false;
  private statusEl?: HTMLElement;
  private repo = "";

  async onload(): Promise<void> {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) {
      new Notice("Vault Autocommit: needs a desktop vault on the local file system.");
      return;
    }
    this.repo = adapter.getBasePath();
    this.settings = { ...DEFAULTS, ...((await this.loadData()) as Partial<Settings> | null) };
    this.state = await loadState(this.repo);

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass("mod-clickable");
    this.statusEl.addEventListener("click", () => this.showLast());
    this.renderStatus();

    this.addCommand({ id: "commit-now", name: "Commit now", callback: () => this.run("manual") });
    this.addCommand({ id: "push-now", name: "Push now", callback: () => this.pushNow() });
    this.addCommand({ id: "show-last-result", name: "Show last result", callback: () => this.showLast() });
    this.addSettingTab(new AutocommitSettingTab(this.app, this));

    // Check about once a minute whether a slot is due. A slot missed while asleep or closed runs on the next check.
    this.registerInterval(window.setInterval(() => void this.tick(), TICK_MS));
    const first = window.setTimeout(() => void this.tick(), FIRST_TICK_MS);
    this.register(() => window.clearTimeout(first));
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.renderStatus();
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    const slot = latestSlot(new Date(), parseSlots(this.settings.slots));
    if (!slot) return;
    if (this.state.lastSlot === undefined) {
      // First run after install: start from the current slot rather than committing at once.
      this.state.lastSlot = slot.getTime();
      await saveState(this.repo, this.state);
      this.renderStatus();
      return;
    }
    if (slot.getTime() > this.state.lastSlot) await this.run("slot", slot);
  }

  private async run(kind: "slot" | "manual", slot?: Date): Promise<void> {
    if (this.running) {
      new Notice("Vault Autocommit: a commit is already running.");
      return;
    }
    this.running = true;
    this.renderStatus("…");
    let res: RunResult;
    try {
      res = await runCommit({ repo: this.repo, push: this.settings.push });
    } catch (e) {
      res = {
        outcome: "error",
        at: new Date().toISOString(),
        files: 0,
        coAuthors: [],
        ahead: 0,
        summary: "Unexpected error",
        detail: String(e instanceof Error ? e.stack ?? e.message : e),
      };
    } finally {
      this.running = false;
    }
    if (res.outcome === "busy") {
      // Leave the slot pending; the next tick retries.
      this.renderStatus();
      return;
    }
    // A blocked or failed slot is not retried every minute; the next slot or "Commit now" retries.
    const handled = slot ?? latestSlot(new Date(), parseSlots(this.settings.slots));
    if (handled && (this.state.lastSlot === undefined || handled.getTime() > this.state.lastSlot)) {
      this.state.lastSlot = handled.getTime();
    }
    this.state.last = res;
    await saveState(this.repo, this.state);
    this.renderStatus();
    this.notify(res, kind);
  }

  private async pushNow(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const res = await runPush(this.repo);
      if (this.state.last) this.state.last.ahead = res.ahead;
      await saveState(this.repo, this.state);
      new Notice(`Vault Autocommit: ${res.summary}`, res.outcome === "push-failed" ? 10000 : 4000);
    } finally {
      this.running = false;
      this.renderStatus();
    }
  }

  private notify(res: RunResult, kind: "slot" | "manual"): void {
    const text = `Vault Autocommit: ${res.summary}`;
    switch (res.outcome) {
      case "blocked":
      case "error":
        new Notice(text, 0); // stays until clicked
        break;
      case "push-failed":
        new Notice(text, 10000);
        break;
      case "nothing":
        if (kind === "manual") new Notice(text, 3000);
        break;
      default:
        if (kind === "manual" || this.settings.noticeOnSuccess) new Notice(text, 4000);
    }
  }

  private renderStatus(override?: string): void {
    if (!this.statusEl) return;
    const last = this.state.last;
    const next = nextSlot(new Date(), parseSlots(this.settings.slots));
    const nextText = next ? `next ${formatStamp(next).slice(11)}` : "no slots set";
    let mark = "";
    if (override) mark = override;
    else if (!last) mark = "";
    else if (last.outcome === "blocked" || last.outcome === "error") mark = "⚠";
    else if (last.ahead > 0) mark = `↑${last.ahead}`;
    else mark = "✓";
    const when = last ? formatStamp(new Date(last.at)).slice(11) : "--:--";
    this.statusEl.setText(`⎇ ${when} ${mark}`.trim());
    this.statusEl.setAttr(
      "aria-label",
      last ? `Vault Autocommit: ${last.summary} (${nextText}). Click for details.` : `Vault Autocommit: ${nextText}`,
    );
  }

  private showLast(): void {
    new ResultModal(this.app, this.state.last, nextSlot(new Date(), parseSlots(this.settings.slots))).open();
  }
}

class ResultModal extends Modal {
  constructor(app: App, private res: RunResult | undefined, private next: Date | undefined) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "Vault Autocommit" });
    const meta = contentEl.createEl("p");
    meta.setText(this.next ? `Next scheduled commit: ${formatStamp(this.next)}` : "No commit times set.");
    if (!this.res) {
      contentEl.createEl("p", { text: "No run yet." });
      return;
    }
    const r = this.res;
    contentEl.createEl("p", { text: `${formatStamp(new Date(r.at))}: ${r.outcome}. ${r.summary}` });
    if (r.coAuthors.length) contentEl.createEl("p", { text: `Co-authors: ${r.coAuthors.join(", ")}` });
    if (r.ahead > 0) contentEl.createEl("p", { text: `${r.ahead} commit(s) not pushed yet.` });
    if (r.detail) {
      const pre = contentEl.createEl("pre");
      pre.setText(r.detail);
      pre.style.whiteSpace = "pre-wrap";
      pre.style.maxHeight = "50vh";
      pre.style.overflow = "auto";
      pre.style.userSelect = "text";
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class AutocommitSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: VaultAutocommit) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("Commit times")
      .setDesc("Local times, comma-separated (HH:MM). A time missed while the Mac slept or Obsidian was closed runs on the next check.")
      .addTextArea((t) =>
        t.setValue(this.plugin.settings.slots).onChange(async (v) => {
          this.plugin.settings.slots = v;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Push after commit")
      .setDesc("Push to the remote after each commit. A failed push is retried on the next run.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.push).onChange(async (v) => {
          this.plugin.settings.push = v;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Notice on success")
      .setDesc("Show a short notice after each scheduled commit. Blocked commits and errors always show a notice.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.noticeOnSuccess).onChange(async (v) => {
          this.plugin.settings.noticeOnSuccess = v;
          await this.plugin.saveSettings();
        }),
      );
  }
}
