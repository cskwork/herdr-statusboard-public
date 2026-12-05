import installedCli from "./cli-path.js";
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { checking, exec, focused, home, notify, run, theme, window } from "herdr";

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const TIMES = ["08:00", "09:00", "12:00", "18:00", "22:00"];
const PROVIDERS = ["claude", "codex", "agy", "local"];
const EFFORTS = ["low", "medium", "high"];
const MODEL_PRESETS = [
  { id: "haiku", label: "Claude Haiku", short: "haiku", provider: "claude", model: "haiku", effort: "medium" },
  { id: "terra", label: "Codex Terra", short: "terra", provider: "codex", model: "gpt-6.1-terra", effort: "medium" },
  { id: "astra", label: "Codex Astra", short: "astra", provider: "codex", model: "gpt-6.2-astra", effort: "medium" },
  { id: "hydrogen", label: "AGY Hydrogen", short: "hydrogen", provider: "agy", model: "gemini-4-hydrogen-medium", effort: "medium" },
  { id: "local", label: "Local", short: "local", provider: "local", model: "local", effort: "medium" },
];
const DEFAULT_ANALYZER = { provider: "claude", model: "haiku", reasoning_effort: "medium" };
const DEFAULT_SCHEDULE = { enabled: false, cadence: "daily", time: "09:00", weekday: 1, provider: "claude", model: "haiku" };

function shortModelLabel(analyzer) {
  const a = analyzer || DEFAULT_ANALYZER;
  if (a.provider === "local") return "local";
  const preset = MODEL_PRESETS.find(p => p.provider === a.provider && p.model === a.model);
  if (preset) return preset.short;
  const raw = a.model || a.provider || "model";
  return raw.length > 12 ? raw.slice(0, 11) + "…" : raw;
}

async function cli(args) {
  const r = await exec(installedCli ?? `${home()}/.local/bin/herdr-prompt-snippets`, [...args, "--json"]);
  if (r.code !== 0) {
    const detail = (r.stderr || r.stdout || `CLI exited with code ${r.code}`).trim();
    let message;
    try { message = JSON.parse(detail).error; } catch { /* Plain stderr is also valid. */ }
    throw new Error(message || detail);
  }
  const result = JSON.parse(r.stdout);
  if (!result.ok) throw new Error(result.error || "The CLI could not complete this action.");
  return result;
}

function button(id, label, action, style = "quiet", icon = null) {
  const t = theme(), primary = style === "primary", selected = style === "selected";
  return h_flex().id(id).h(25).px(6).gap(4).flex_none().items_center().justify_center().rounded(5)
    .text_size(11).text_color(primary ? t.solid_foreground : selected ? t.accent : t.foreground)
    .when(primary, el => el.bg(t.solid))
    .when(selected, el => el.bg(t.selected))
    .when(style === "secondary", el => el.bg(t.raised).border(1).border_color(t.border))
    .when(Boolean(action), el => el.cursor_pointer().hover(s => primary ? s.opacity(0.88) : s.bg(t.hover))
      .on_click((_event, cx) => action(cx)))
    .when(!action && !icon, el => el.opacity(0.55))
    .when(Boolean(icon), el => el.child(icon)).child(label);
}

function field(element) {
  const t = theme();
  return element.min_w(0).px(8).rounded(6).border(1).border_color(t.input)
    .bg(t.background).text_size(12).text_color(t.foreground);
}

function card() {
  const t = theme();
  return v_flex().flex_none().p(10).gap(6).rounded(8).bg(t.raised).border(1).border_color(t.border);
}

function actionRow() {
  return h_flex().items_center().flex_wrap().gap(6);
}

function scheduleLabel(s) {
  if (!s.enabled) return "Auto: Off";
  return `Auto: ${s.cadence === "weekly" ? "Weekly " + DAYS[s.weekday - 1] : "Daily"} ${s.time}`;
}

function toast(body, level = "info") {
  notify({ title: "Snippets", body, level });
}

export default class Snippets extends View {
  init(_props, cx) {
    this.snippets = [];
    this.config = {};
    this.schedule = DEFAULT_SCHEDULE;
    this.revision = 0;
    this.filterInput = InputState.new({ placeholder: "Filter snippets…" });
    this.timeInput = InputState.new({ placeholder: "HH:MM" });
    this.modelInput = InputState.new({ placeholder: "Model ID (e.g. haiku, gpt-6.1-terra)" });
    this.schedModelInput = InputState.new({ placeholder: "Auto model ID (e.g. haiku)" });
    this.titleInput = InputState.new({ placeholder: "Short label (e.g. Commit & release)" });
    this.textInput = TextareaState.new({ rows: 3, placeholder: "Prompt phrase to paste into chat…" });
    this.textInput.set_auto_grow(2, 6);
    this.textInput.set_soft_wrap(true);
    for (const input of [this.filterInput, this.timeInput, this.modelInput, this.schedModelInput, this.titleInput, this.textInput]) {
      input.on("change", (_e, cx) => cx.notify());
    }
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(30000, cx => { if (window()?.visible && !this.analyzing) this.refresh(cx); });
  }

  setAnalyzing(running, cx) {
    this.analyzing = running;
    if (running && !this.poll) {
      this.poll = cx.timer.every(2000, cx => { if (window()?.visible) this.refresh(cx); });
    } else if (!running && this.poll) {
      this.poll.cancel();
      this.poll = null;
    }
  }

  refresh(cx) {
    if (this.reading || this.busy || window()?.visible === false) return;
    const revision = this.revision;
    this.reading = true;
    cx.spawn(async cx => {
      try {
        const data = await cli(["list"]);
        if (revision !== this.revision) return;
        const status = data.analysis_status, wasRunning = this.analyzing;
        this.snippets = data.store.snippets;
        this.analysis = data.store.last_analysis;
        this.config = data.config;
        this.schedule = data.schedule_status;
        this.loaded = true;
        if (this.error?.source === "list") this.error = null;
        this.setAnalyzing(status.running, cx);
        const failure = status.error || (["stale", "failed"].includes(status.stage) && "Analysis stopped before finishing.");
        if (failure && !status.running) {
          const key = JSON.stringify([status.started_at, status.finished_at, failure]);
          if (this.reportedFailure !== key) {
            this.reportedFailure = key;
            this.error = { message: failure, retry: cx => this.analyze(cx) };
            if (wasRunning) toast(failure, "error");
          }
        } else if (wasRunning && !status.running) {
          toast("Updated top 10 prompt snippets", "success");
        }
      } catch (e) {
        if (revision === this.revision && (!this.error || this.error.source === "list")) {
          this.error = { source: "list", message: e.message, retry: cx => this.refresh(cx) };
        }
      } finally {
        this.reading = false;
        cx.notify();
      }
    });
  }

  // Ignore older list snapshots once a command has started. Mutations return the new store.
  command(cx, args, done, retry, failed) {
    if (this.busy) return;
    this.busy = true;
    this.revision++;
    this.error = null;
    cx.spawn(async cx => {
      try {
        const result = await cli(args);
        if (result.store) this.snippets = result.store.snippets;
        done?.(result, cx);
      } catch (e) {
        this.error = { message: e.message, retry };
        failed?.(cx);
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
    cx.notify();
  }

  analyze(cx) {
    if (this.busy || this.analyzing) return;
    this.setAnalyzing(true, cx);
    this.command(cx, ["analyze", "--bg"], null, cx => this.analyze(cx), cx => {
      this.setAnalyzing(false, cx);
      toast(this.error.message, "error");
    });
  }

  rememberTerminal(f) {
    if (!f) return;
    if (this.space !== f.space || this.tab !== f.tab) {
      this.lastPane = this.lastTerminal = null;
    }
    this.space = f.space;
    this.tab = f.tab;
    if (f.terminal) {
      this.lastTerminal = f.terminal;
      this.lastPane = f.pane;
    }
  }

  paste(item, cx) {
    this.rememberTerminal(focused());
    const terminal = this.lastTerminal, pane = this.lastPane;
    const space = this.space, tab = this.tab;
    const retry = cx => this.paste(item, cx);
    if (!terminal) return this.showError("Focus a terminal to paste this snippet.", retry, cx);
    this.command(cx, ["paste", "--id", item.id], () => {
      const current = focused();
      if (current && (current.space !== space || current.tab !== tab || (current.terminal && current.terminal !== terminal))) {
        throw new Error("Terminal focus changed. Select the destination and retry.");
      }
      run("pane.focus", pane ? { pane } : { terminal });
      run("terminal.paste");
      toast("Pasted");
    }, retry);
  }

  send(item, cx) {
    const terminal = focused()?.terminal;
    const retry = cx => this.send(item, cx);
    if (!terminal) return this.showError("Focus a terminal to send this snippet.", retry, cx);
    this.command(cx, ["send", "--id", item.id, "--terminal", terminal], () => toast("Sent"), retry);
  }

  showError(message, retry, cx) {
    this.error = { message, retry };
    cx.notify();
  }

  edit(item, cx) {
    this.closeForms();
    this.editor = { id: item?.id, pinned: item?.pinned ?? false };
    this.titleInput.set_value(item?.title ?? "");
    this.textInput.set_value(item?.text ?? "");
    cx.notify();
  }

  closeForms() {
    this.titleInput.blur();
    this.textInput.blur();
    this.timeInput.blur();
    this.modelInput.blur();
    this.schedModelInput.blur();
    this.editor = this.draft = this.modelDraft = null;
  }

  save(cx) {
    const title = this.titleInput.value(), text = this.textInput.value();
    if (!title.trim() || !text.trim() || !this.editor) return;
    const { id, pinned } = this.editor;
    const args = id ? ["update", "--id", id] : ["add"];
    args.push(`--title=${title}`, `--text=${text}`);
    if (id) args.push("--pin", String(pinned));
    else if (pinned) args.push("--pin");
    this.command(cx, args, () => { this.closeForms(); toast("Snippet saved"); }, cx => this.save(cx));
  }

  remove(item, cx) {
    this.command(cx, ["delete", "--id", item.id], result => {
      this.lastDeleted = result.deleted;
      if (this.editor?.id === item.id) this.closeForms();
    }, cx => this.remove(item, cx));
  }

  undo(cx) {
    const item = this.lastDeleted;
    if (!item) return;
    const args = ["add", `--title=${item.title}`, `--text=${item.text}`];
    if (item.pinned) args.push("--pin");
    if (item.tags?.length) args.push(`--tags=${item.tags.join(",")}`);
    this.command(cx, args, () => { this.lastDeleted = null; toast("Added back as a custom snippet"); }, cx => this.undo(cx));
  }

  pin(item, cx) {
    this.command(cx, ["update", "--id", item.id, "--pin", String(!item.pinned)], null, cx => this.pin(item, cx));
  }

  toggleModel(cx) {
    const open = !this.modelDraft;
    this.closeForms();
    if (open) {
      const a = this.config.analyzer || DEFAULT_ANALYZER;
      const provider = a.provider || "claude";
      this.modelDraft = {
        provider,
        effort: a.reasoning_effort || "medium",
      };
      this.modelInput.set_value(provider === "local" ? "local" : (a.model || "haiku"));
    }
    cx.notify();
  }

  saveModel(cx) {
    if (!this.modelDraft) return;
    const provider = this.modelDraft.provider;
    const model = provider === "local" ? "local" : this.modelInput.value().trim();
    if (!model) {
      return this.showError("Enter a model ID (e.g. haiku, gpt-6.1-terra).", cx => this.saveModel(cx), cx);
    }
    const args = ["config", "set", "--provider", provider, `--model=${model}`];
    if (provider === "codex") args.push("--effort", this.modelDraft.effort || "medium");
    this.command(cx, args, result => {
      this.config = result.config;
      this.closeForms();
      toast(`Analyze model: ${provider} · ${model}`);
    }, cx => this.saveModel(cx));
  }

  toggleSchedule(cx) {
    const open = !this.draft;
    this.closeForms();
    if (open) {
      const provider = this.schedule.provider || "claude";
      this.draft = {
        ...this.schedule,
        provider,
      };
      this.timeInput.set_value(this.draft.time);
      this.schedModelInput.set_value(provider === "local" ? "local" : (this.schedule.model || "haiku"));
    }
    cx.notify();
  }

  saveSchedule(cx) {
    if (!this.draft) return;
    const { enabled, cadence, weekday, provider } = this.draft, time = this.timeInput.value().trim();
    const model = provider === "local" ? "local" : this.schedModelInput.value().trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
      return this.showError("Enter a time from 00:00 to 23:59.", cx => this.saveSchedule(cx), cx);
    }
    if (!model) {
      return this.showError("Enter a model ID for auto-extract.", cx => this.saveSchedule(cx), cx);
    }
    const args = [
      "schedule", "set", "--enabled", String(enabled), "--cadence", cadence,
      "--time", time, "--weekday", String(weekday), "--provider", provider, `--model=${model}`,
    ];
    this.command(cx, args, result => {
      this.schedule = result.schedule_status;
      this.closeForms();
      toast("Schedule saved");
    }, cx => this.saveSchedule(cx));
  }

  modelDrawer(t) {
    const draft = this.modelDraft, currentModel = draft.provider === "local" ? "local" : this.modelInput.value().trim();
    const choice = (id, label, selected, choose) => button(id, label, this.busy ? null : cx => {
      choose(); cx.notify();
    }, selected ? "selected" : "quiet");
    return card().gap(8)
      .child(h_flex().items_center().justify_between()
        .child(div().font_semibold().child("Analyze model"))
        .child(div().text_size(11).text_color(t.dim).child(draft.provider === "local" ? "local" : `${draft.provider} · ${currentModel || "—"}`)))
      .child(actionRow().children(MODEL_PRESETS.map(p =>
        choice(`mp-${p.id}`, p.label,
          p.provider === "local" ? draft.provider === "local" : (draft.provider === p.provider && currentModel === p.model),
          () => {
            draft.provider = p.provider;
            draft.effort = p.effort;
            if (p.provider === "local") this.modelInput.blur();
            this.modelInput.set_value(p.model);
          }))))
      .child(actionRow().children(PROVIDERS.map(provider =>
        choice(`mprov-${provider}`, provider, draft.provider === provider, () => {
          draft.provider = provider;
          if (provider === "local") {
            this.modelInput.blur();
            this.modelInput.set_value("local");
            return;
          }
          const preset = MODEL_PRESETS.find(p => p.provider === provider);
          if (preset && (!this.modelInput.value().trim() || MODEL_PRESETS.some(x => x.model === this.modelInput.value().trim()))) {
            this.modelInput.set_value(preset.model);
          }
        }))))
      .when(draft.provider !== "local", el => el.child(field(Input.new(this.modelInput)).h(30)))
      .when(draft.provider === "codex", el => el.child(actionRow()
        .child(div().text_size(11).text_color(t.dim).child("Effort"))
        .children(EFFORTS.map(e => choice(`meff-${e}`, e, draft.effort === e, () => { draft.effort = e; })))))
      .child(actionRow()
        .child(button("model-save", "Save Model", this.busy ? null : cx => this.saveModel(cx), "secondary"))
        .child(button("model-close", "Close", this.busy ? null : cx => this.toggleModel(cx))));
  }

  scheduleDrawer(t) {
    const draft = this.draft, schedModel = draft.provider === "local" ? "local" : this.schedModelInput.value().trim();
    const choice = (id, label, selected, choose) => button(id, label, this.busy ? null : cx => {
      choose(); cx.notify();
    }, selected ? "selected" : "quiet");
    return card().gap(8)
      .child(h_flex().items_center().justify_between().child(div().font_semibold().child("Auto-extract"))
        .child(button("schedule-enabled", draft.enabled ? "On" : "Off", this.busy ? null : cx => {
          draft.enabled = !draft.enabled; cx.notify();
        }, "secondary", div().size(6).rounded(3).bg(draft.enabled ? t.done : t.dim))))
      .child(actionRow().children(["daily", "weekly"].map(value =>
        choice(value, value === "daily" ? "Daily" : "Weekly", draft.cadence === value, () => { draft.cadence = value; }))))
      .when(draft.cadence === "weekly", el => el.child(actionRow().children(DAYS.map((day, i) =>
        choice(day, day, draft.weekday === i + 1, () => { draft.weekday = i + 1; })))))
      .child(actionRow().children(TIMES.map(time => choice(time, time, this.timeInput.value() === time, () => this.timeInput.set_value(time))))
        .child(field(Input.new(this.timeInput)).w(68).h(28)))
      .child(div().text_size(11).text_color(t.dim).child(draft.provider === "local" ? "Auto model: local" : `Auto model: ${draft.provider} · ${schedModel || "—"}`))
      .child(actionRow().children(MODEL_PRESETS.map(p =>
        choice(`sp-${p.id}`, p.label,
          p.provider === "local" ? draft.provider === "local" : (draft.provider === p.provider && schedModel === p.model),
          () => {
            draft.provider = p.provider;
            if (p.provider === "local") this.schedModelInput.blur();
            this.schedModelInput.set_value(p.model);
          }))))
      .child(actionRow().children(PROVIDERS.map(provider =>
        choice(`sprov-${provider}`, provider, draft.provider === provider, () => {
          draft.provider = provider;
          if (provider === "local") {
            this.schedModelInput.blur();
            this.schedModelInput.set_value("local");
            return;
          }
          const preset = MODEL_PRESETS.find(p => p.provider === provider);
          if (preset && (!this.schedModelInput.value().trim() || MODEL_PRESETS.some(x => x.model === this.schedModelInput.value().trim()))) {
            this.schedModelInput.set_value(preset.model);
          }
        }))))
      .when(draft.provider !== "local", el => el.child(field(Input.new(this.schedModelInput)).h(28)))
      .child(actionRow().child(button("schedule-save", "Save Schedule", this.busy ? null : cx => this.saveSchedule(cx), "secondary"))
        .child(button("schedule-close", "Close", this.busy ? null : cx => this.toggleSchedule(cx))));
  }

  editorCard() {
    const ready = this.titleInput.value().trim() && this.textInput.value().trim() && !this.busy;
    return card().gap(8).child(div().font_semibold().child(this.editor.id ? "Edit Snippet" : "New Snippet"))
      .child(field(Input.new(this.titleInput)).h(32))
      .child(field(Textarea.new(this.textInput)).py(4))
      .child(actionRow().child(button("editor-pin", this.editor.pinned ? "Pinned (keep on re-analyze)" : "Not pinned",
        this.busy ? null : cx => { this.editor.pinned = !this.editor.pinned; cx.notify(); }, this.editor.pinned ? "selected" : "secondary")))
      .child(actionRow().child(button("editor-save", "Save", ready ? cx => this.save(cx) : null, "primary"))
        .child(button("editor-cancel", "Cancel", this.busy ? null : cx => { this.closeForms(); cx.notify(); })));
  }

  snippetCard(item, rank, t) {
    const meta = item.pinned ? "Pinned" : item.source === "custom" ? "Custom" : item.count > 0 ? `${item.count}×` : "";
    const action = (label, fn) => button(`${item.id}-${label}`, label, this.busy ? null : cx => fn.call(this, item, cx));
    return card().child(v_flex().id(`body-${item.id}`).gap(4).rounded(4).cursor_pointer()
      .hover(s => s.bg(t.hover)).on_click((_e, cx) => this.paste(item, cx))
      .child(h_flex().gap(6).items_center().child(div().text_size(11).text_color(t.dim).child(`#${rank}`))
        .child(div().flex_1().min_w(0).text_size(12.8).font_semibold().truncate().child(item.title))
        .child(div().text_size(11).text_color(item.pinned ? t.accent : t.dim).child(meta)))
      .child(div().text_size(12).line_height("16px").max_h(48).overflow_hidden().text_color(t.muted).child(item.text)))
      .child(actionRow().child(action("Paste", this.paste)).child(action("Send", this.send))
        .child(action(item.pinned ? "Unpin" : "Pin", this.pin)).child(action("Edit", this.edit)).child(action("Delete", this.remove)));
  }

  footer() {
    const a = this.analysis;
    if (!a?.finished_at) return "Click any snippet to paste without Enter";
    const d = new Date(a.finished_at);
    const two = n => String(n).padStart(2, "0");
    return [`Last analyzed ${two(d.getHours())}:${two(d.getMinutes())}`, `${a.scanned_prompts.toLocaleString("en-US")} prompts`, a.model].filter(Boolean).join(" · ");
  }

  render() {
    this.rememberTerminal(focused());
    const t = theme(), query = this.filterInput.value().trim().toLowerCase();
    const matches = this.snippets.map((item, i) => ({ item, rank: i + 1 }))
      .filter(({ item }) => !query || (item.title + "\n" + item.text).toLowerCase().includes(query));
    const analyze = this.analyzing || this.busy ? null : cx => this.analyze(cx);
    const add = this.busy ? null : cx => this.edit(null, cx);
    const spinner = this.analyzing ? svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.solid_foreground).spin(900) : null;

    // The scrollbar wraps its element. Give that wrapper a bounded viewport.
    const list = v_flex().id("snippet-list").size_full().min_h(0).flex_1().p(8).gap(8).overflow_y_scrollbar()
      .when(Boolean(this.modelDraft), el => el.child(this.modelDrawer(t)))
      .when(Boolean(this.draft), el => el.child(this.scheduleDrawer(t)))
      .when(Boolean(this.editor), el => el.child(this.editorCard()))
      .when(Boolean(this.lastDeleted), el => el.child(actionRow()
        .child(div().flex_1().truncate().text_color(t.muted).child(`Deleted '${this.lastDeleted.title}'`))
        .child(button("undo", "Undo", this.busy ? null : cx => this.undo(cx), "secondary")
          .tooltip("Add this prompt back as a custom snippet at the end of the list"))))
      .when(Boolean(this.error), el => el.child(card().border_color(t.blocked)
        .child(div().text_color(t.blocked).child(this.error.message))
        .child(actionRow().child(button("retry", "Retry", this.busy ? null : this.error.retry, "secondary"))
          .child(button("dismiss", "Dismiss", cx => { this.error = null; cx.notify(); })))))
      .children(matches.map(({ item, rank }) => this.snippetCard(item, rank, t)))
      .when(!matches.length && this.snippets.length > 0, el => el.child(div().p(10).text_color(t.dim).child("No snippets match this filter.")))
      .when(!this.snippets.length && !this.error && !this.editor && !this.draft && !this.modelDraft, el => el.child(
        v_flex().flex_1().min_h(90).gap(8).items_center().justify_center()
          .child(div().font_semibold().child(this.loaded || checking() ? "No snippets yet" : "Loading snippets…"))
          .when(this.loaded || checking(), row => row.child(div().text_color(t.muted).child("Analyze your prompts or add a snippet."))
            .child(actionRow().justify_center().child(button("empty-analyze", "Run Analyze", analyze, "secondary"))
              .child(button("empty-add", "+ Add manually", add))))));
    const analyzer = this.config.analyzer || DEFAULT_ANALYZER;
    return v_flex().id("snippets").size_full().min_h(0).overflow_hidden().bg(t.surface).text_color(t.foreground).text_size(12)
      .child(h_flex().flex_none().px(10).h(38).gap(6).items_center()
        .child(div().text_size(13.5).font_semibold().child("Snippets"))
        .child(div().flex_1().text_size(11.5).text_color(t.dim).child(String(this.snippets.length)))
        .child(button("add", "+ Add", add, "secondary"))
        .child(button("analyze", this.analyzing ? "Analyzing…" : "Analyze", analyze, "primary", spinner)))
      .child(h_flex().flex_none().px(8).pb(6).gap(6).items_center()
        .child(field(Input.new(this.filterInput)).flex_1().h(30))
        .child(button("model", shortModelLabel(analyzer), this.loaded && !this.busy ? cx => this.toggleModel(cx) : null,
          this.modelDraft ? "selected" : "secondary").tooltip(`Analyze model: ${analyzer.provider} · ${analyzer.model}`))
        .child(button("schedule", scheduleLabel(this.schedule), this.loaded && !this.busy ? cx => this.toggleSchedule(cx) : null,
          this.draft ? "selected" : "secondary")))
      .child(div().flex_1().min_h(0).relative().child(div().absolute().inset_0().child(list)))
      .child(div().flex_none().px(10).py(5).border_t(1).border_color(t.border).text_size(11).text_color(t.dim).truncate().child(this.footer()));
  }
}
