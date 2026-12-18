(() => {
  "use strict";

  const state = {
    inspect: null,
    plan: null,
    spansById: new Map(),
    overlaysSpecById: new Map(),
    takeOverrides: {},
    branchOverrides: {},
    selected: null, // { kind: 'span' | 'overlay', id: string }
    activeTab: "selection",
    resolveMs: null,

    // Audio player state
    audioCtx: null,
    audioBuffer: null,
    audioPeaks: null,
    audioSource: null,
    audioPlaying: false,
    audioStartCtxTime: 0,
    audioOffsetSec: 0,
    audioStale: false,
    audioCompileMs: null,
    rafId: null,
    isScrubbing: false,
  };

  const ACT_COLORS = ["#38bdf8", "#ff5a36", "#2dd4bf", "#a78bfa", "#f59e0b"];

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function ratToSec(rat) {
    if (!rat) return 0;
    if (Array.isArray(rat)) return Number(rat[0]) / Math.max(1, Number(rat[1]));
    if (typeof rat === "object" && "num" in rat && "den" in rat) {
      return Number(rat.num) / Math.max(1, Number(rat.den));
    }
    return Number(rat) || 0;
  }

  function formatRat(rat) {
    if (!rat) return "0/1";
    const num = Array.isArray(rat) ? rat[0] : rat.num;
    const den = Array.isArray(rat) ? rat[1] : rat.den;
    return den === 1 ? `${num}s` : `${num}/${den}s`;
  }

  function formatTimecode(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const mins = Math.floor(s / 60);
    const rem = s - mins * 60;
    const whole = Math.floor(rem);
    const ms = Math.round((rem - whole) * 1000);
    const adjWhole = ms === 1000 ? whole + 1 : whole;
    const adjMs = ms === 1000 ? 0 : ms;
    return `${String(mins).padStart(2, "0")}:${String(adjWhole).padStart(2, "0")}.${String(adjMs).padStart(3, "0")}`;
  }

  function formatBytes(bytes) {
    if (bytes == null) return "—";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function showToast(message, kind = "ok") {
    const container = $("toast-container");
    const el = document.createElement("div");
    el.className = `toast ${kind}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 220ms ease";
      setTimeout(() => el.remove(), 240);
    }, 3200);
  }

  function buildOverrideQuery() {
    const params = new URLSearchParams();
    for (const [spanId, takeId] of Object.entries(state.takeOverrides)) {
      params.append("take", `${spanId}:${takeId}`);
    }
    for (const [bpId, branchId] of Object.entries(state.branchOverrides)) {
      params.append("branch", `${bpId}:${branchId}`);
    }
    return params.toString();
  }

  function getOverrideCount() {
    return Object.keys(state.takeOverrides).length + Object.keys(state.branchOverrides).length;
  }

  function indexInspectData(inspect) {
    state.inspect = inspect;
    state.spansById.clear();
    for (const s of inspect.spans || []) {
      state.spansById.set(s.id, s);
    }
    state.overlaysSpecById.clear();
    for (const o of inspect.overlays_spec || []) {
      state.overlaysSpecById.set(o.id, o);
    }
  }

  // API calls
  async function loadInitial() {
    try {
      const [inspectRes, resolveRes] = await Promise.all([
        fetch("/api/inspect"),
        fetch("/api/resolve"),
      ]);
      if (!inspectRes.ok) throw new Error(`Inspect failed: ${inspectRes.status}`);
      if (!resolveRes.ok) throw new Error(`Resolve failed: ${resolveRes.status}`);

      const inspect = await inspectRes.json();
      const resolveMsHeader = resolveRes.headers.get("X-Cutfile-Resolve-Ms");
      state.resolveMs = resolveMsHeader ? Number.parseFloat(resolveMsHeader) : null;
      const plan = await resolveRes.json();

      indexInspectData(inspect);
      state.plan = plan;

      // Default selection: first span with human_signal, otherwise first span
      if (!state.selected && plan.spans.length > 0) {
        const featured = plan.spans.find((s) => s.meta && s.meta.human_signal) || plan.spans[0];
        state.selected = { kind: "span", id: featured.span_id };
      }

      renderAll();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
    }
  }

  async function resolveLive(markAudioStale = true) {
    const qs = buildOverrideQuery();
    const url = qs ? `/api/resolve?${qs}` : "/api/resolve";
    const t0 = performance.now();
    const res = await fetch(url);
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `Resolve failed (${res.status})`);
    }
    const headerMs = res.headers.get("X-Cutfile-Resolve-Ms");
    state.resolveMs = headerMs ? Number.parseFloat(headerMs) : performance.now() - t0;
    state.plan = await res.json();

    if (markAudioStale && state.audioBuffer) {
      state.audioStale = true;
      $("waveform-stale").hidden = false;
    }

    renderAll();

    if ($("chk-auto-audition").checked) {
      await auditionAudio();
    }
  }

  async function commitOverrides() {
    const count = getOverrideCount();
    if (count === 0) return;

    const btn = $("btn-commit");
    btn.disabled = true;
    btn.textContent = "Committing…";

    try {
      const res = await fetch("/api/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          takeOverrides: state.takeOverrides,
          branchOverrides: state.branchOverrides,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Commit failed (${res.status})`);

      const tCount = Object.keys(data.committed.takes || {}).length;
      const bCount = Object.keys(data.committed.branches || {}).length;
      state.takeOverrides = {};
      state.branchOverrides = {};
      indexInspectData(data.inspect);
      state.plan = data.plan;

      renderAll();
      const parts = [];
      if (tCount) parts.push(`${tCount} take${tCount > 1 ? "s" : ""}`);
      if (bCount) parts.push(`${bCount} branch${bCount > 1 ? "es" : ""}`);
      showToast(`Committed ${parts.join(" & ")} atomically to ${state.inspect.file.basename}`, "ok");
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      btn.textContent = "Commit to .cut";
      updateSyncHeader();
    }
  }

  // Superposition Actions
  async function selectTake(spanId, takeId) {
    const spanSpec = state.spansById.get(spanId);
    if (!spanSpec) return;

    if (spanSpec.active_take_id === takeId) {
      delete state.takeOverrides[spanId];
    } else {
      state.takeOverrides[spanId] = takeId;
    }
    state.selected = { kind: "span", id: spanId };

    try {
      await resolveLive(true);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
    }
  }

  async function selectBranch(bpId, branchId) {
    const bpSpec = (state.inspect.branch_points || []).find((b) => b.id === bpId);
    if (!bpSpec) return;

    if (bpSpec.active_branch_id === branchId) {
      delete state.branchOverrides[bpId];
    } else {
      state.branchOverrides[bpId] = branchId;
    }

    try {
      await resolveLive(true);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
    }
  }

  async function resetOverrides() {
    if (getOverrideCount() === 0) return;
    state.takeOverrides = {};
    state.branchOverrides = {};
    try {
      await resolveLive(true);
      showToast("Reverted to persisted .cut state", "ok");
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
    }
  }

  // Renderers
  function renderAll() {
    if (!state.inspect || !state.plan) return;
    renderHeader();
    renderStoryContract();
    renderBranchesBar();
    renderTimeline();
    renderWarnings();
    renderInspectorTabs();
    if (state.audioBuffer) drawWaveform();
    window.__cutfileSelectTake = selectTake;
    window.__cutfileSelectBranch = selectBranch;
    window.dispatchEvent(
      new CustomEvent("cutfile:plan-updated", {
        detail: {
          inspect: state.inspect,
          plan: state.plan,
          takeOverrides: { ...state.takeOverrides },
          branchOverrides: { ...state.branchOverrides },
        },
      })
    );
  }

  function updateSyncHeader() {
    const count = getOverrideCount();
    const badge = $("sync-badge");
    const label = $("sync-label");
    const btnReset = $("btn-reset");
    const btnCommit = $("btn-commit");

    if (count > 0) {
      badge.className = "sync-badge dirty";
      label.textContent = `PREVIEW · ${count} OVERRIDE${count > 1 ? "S" : ""}`;
      btnReset.disabled = false;
      btnCommit.disabled = false;
    } else {
      badge.className = "sync-badge synced";
      label.textContent = "SYNCED TO DISK";
      btnReset.disabled = true;
      btnCommit.disabled = true;
    }
  }

  function renderHeader() {
    const { file, film } = state.inspect;
    const plan = state.plan;
    const fpsVal = ratToSec(film.fps);

    $("file-name").textContent = file.basename;
    $("file-specs").textContent = `${film.width}×${film.height} · ${fpsVal.toFixed(3)}fps · ${(film.sample_rate / 1000).toFixed(0)}kHz ${film.channels}ch · ${film.target_lufs} LUFS · ${formatBytes(file.size_bytes)}`;

    $("total-duration-tc").textContent = formatTimecode(plan.duration_seconds);
    $("total-duration-rat").textContent = formatRat(plan.duration);

    if (state.resolveMs != null) {
      $("resolve-latency-badge").textContent = `resolve: ${state.resolveMs.toFixed(2)} ms`;
    }

    updateSyncHeader();
    updatePlayheadReadout();
  }

  function renderStoryContract() {
    const { film, meta, events, locks, assets, blobs } = state.inspect;
    const plan = state.plan;

    $("film-id-badge").textContent = `· ${film.id} (${film.schema_version})`;
    $("story-title").textContent = (meta && meta.title) || film.id;
    const argEl = $("story-argument");
    if (meta && meta.argument) {
      argEl.textContent = String(meta.argument);
      argEl.hidden = false;
    } else {
      argEl.textContent = "No root story argument declared in film.meta.";
    }

    const lockText = locks.total_gen_nodes === 0
      ? `${locks.total} locks`
      : `${locks.locked_gen_nodes}/${locks.total_gen_nodes} LOCKED`;

    $("story-stats").innerHTML = `
      <div class="stat-box">
        <div class="stat-k">Beats</div>
        <div class="stat-v mono">${plan.spans.length}</div>
      </div>
      <div class="stat-box">
        <div class="stat-k">Overlays</div>
        <div class="stat-v mono">${plan.overlays.length}</div>
      </div>
      <div class="stat-box">
        <div class="stat-k">Events</div>
        <div class="stat-v mono">${events.total}</div>
      </div>
      <div class="stat-box">
        <div class="stat-k">Assets / Blobs</div>
        <div class="stat-v mono">${assets.length} / ${blobs.count}</div>
      </div>
      <div class="stat-box">
        <div class="stat-k">Gen Locks</div>
        <div class="stat-v mono ${locks.all_gen_locked ? "ok" : ""}">${escapeHtml(lockText)}</div>
      </div>
    `;

    // Acts strip
    const actsStrip = $("acts-strip");
    const acts = meta && meta.structure && Array.isArray(meta.structure.acts) ? meta.structure.acts : [];
    if (acts.length === 0) {
      actsStrip.hidden = true;
      return;
    }

    // Compute actual duration share per act
    const actDurations = new Map();
    let spanTotal = 0;
    for (const sp of plan.spans) {
      const d = ratToSec(sp.duration);
      spanTotal += d;
      const actId = sp.meta && sp.meta.act ? String(sp.meta.act) : "";
      if (actId) actDurations.set(actId, (actDurations.get(actId) || 0) + d);
    }

    actsStrip.hidden = false;
    actsStrip.innerHTML = acts
      .map((act, idx) => {
        const target = typeof act.target_share === "number" ? act.target_share : 1 / acts.length;
        const actualDur = actDurations.get(act.id) || 0;
        const actualShare = spanTotal > 0 ? actualDur / spanTotal : 0;
        const color = ACT_COLORS[idx % ACT_COLORS.length];
        return `
          <div class="act-pill" style="--act-weight: ${Math.max(0.15, actualShare || target)}; --act-color: ${color};">
            <div class="act-top">
              <span class="act-name">${escapeHtml(act.id.toUpperCase())} · ${escapeHtml(act.name || act.id)}</span>
              <span class="act-shares mono">${Math.round(actualShare * 100)}% <span class="muted">(target ${Math.round(target * 100)}%)</span></span>
            </div>
            <div class="act-bar-bg">
              <div class="act-bar-fill" style="width: ${Math.min(100, Math.round(actualShare * 100))}%"></div>
            </div>
          </div>
        `;
      })
      .join("");
  }

  function renderBranchesBar() {
    const bar = $("branches-bar");
    const bps = state.inspect.branch_points || [];
    if (bps.length === 0) {
      bar.hidden = true;
      return;
    }

    bar.hidden = false;
    bar.innerHTML = bps
      .map((bp) => {
        const activeId = state.branchOverrides[bp.id] ?? bp.active_branch_id;
        const isOverridden = Object.prototype.hasOwnProperty.call(state.branchOverrides, bp.id);
        const note = bp.meta && bp.meta.note ? String(bp.meta.note) : "";

        const buttonsHtml = bp.branches
          .map((br) => {
            const isSelected = br.id === activeId;
            const cls = [
              "branch-btn",
              isSelected ? "active" : "",
              isSelected && isOverridden ? "overridden" : "",
            ]
              .filter(Boolean)
              .join(" ");
            const label = (br.meta && br.meta.label) || (br.sequence_meta && br.sequence_meta.label) || "";
            const tooltip = (br.sequence_meta && br.sequence_meta.label) || br.sequence_id;
            return `
              <button type="button" class="${cls}" data-bp="${escapeHtml(bp.id)}" data-branch="${escapeHtml(br.id)}" title="${escapeHtml(tooltip)}">
                <span class="b-id">${escapeHtml(br.id)}</span>
                ${label ? `<span class="b-label">· ${escapeHtml(label)}</span>` : ""}
              </button>
            `;
          })
          .join("");

        return `
          <div class="branch-group">
            <div class="branch-meta">
              <span class="branch-badge">SEAM FORK</span>
              <span class="branch-id mono">${escapeHtml(bp.id)}</span>
              ${note ? `<span class="branch-note">${escapeHtml(note)}</span>` : ""}
            </div>
            <div class="branch-pills">${buttonsHtml}</div>
          </div>
        `;
      })
      .join("");

    bar.querySelectorAll(".branch-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectBranch(btn.dataset.bp, btn.dataset.branch);
      });
    });
  }

  function renderTimeline() {
    const plan = state.plan;
    const totalSec = Math.max(0.001, plan.duration_seconds);

    // 1. Time Ruler
    const ruler = $("timeline-ruler");
    const step = totalSec <= 5 ? 0.5 : totalSec <= 15 ? 1 : totalSec <= 40 ? 2 : 5;
    let rulerHtml = "";
    for (let t = 0; t < totalSec - step * 0.25; t += step) {
      const pct = (t / totalSec) * 100;
      rulerHtml += `<div class="ruler-tick" style="left: ${pct.toFixed(4)}%">${t.toFixed(step < 1 ? 1 : 0)}s</div>`;
    }
    rulerHtml += `<div class="ruler-tick end-tick" style="left: 100%">${totalSec.toFixed(2)}s</div>`;
    ruler.innerHTML = rulerHtml;

    // 2. Rising-Action SVG Curve
    renderRisingActionCurve(plan.spans, totalSec);

    // 3. Spans Track
    $("spans-count").textContent = String(plan.spans.length);
    const spansLane = $("spans-lane");
    const actsOrder =
      (state.inspect.meta && state.inspect.meta.structure && state.inspect.meta.structure.acts
        ? state.inspect.meta.structure.acts.map((a) => a.id)
        : []);

    spansLane.innerHTML = plan.spans
      .map((sp) => {
        const startSec = ratToSec(sp.start);
        const endSec = ratToSec(sp.end);
        const durSec = ratToSec(sp.duration);
        const leftPct = (startSec / totalSec) * 100;
        const widthPct = Math.max(2, ((endSec - startSec) / totalSec) * 100);

        const spec = state.spansById.get(sp.span_id);
        const takes = spec ? spec.takes : [{ id: sp.take_id, duration_seconds: durSec }];
        const persistedTakeId = spec ? spec.active_take_id : sp.take_id;
        const isOverridden = Object.prototype.hasOwnProperty.call(state.takeOverrides, sp.span_id);

        const role = sp.meta && sp.meta.role ? String(sp.meta.role) : "BEAT";
        const actId = sp.meta && sp.meta.act ? String(sp.meta.act) : "";
        const actIdx = actsOrder.indexOf(actId);
        const accentColor = actIdx >= 0 ? ACT_COLORS[actIdx % ACT_COLORS.length] : "#ff5a36";

        const rawSig = sp.meta && sp.meta.human_signal;
        const sigTag = rawSig ? (typeof rawSig === "string" ? rawSig : rawSig.tag) : null;
        const sigNote = rawSig && typeof rawSig === "object" && rawSig.note ? String(rawSig.note) : "";
        const sigLower = sigTag ? String(sigTag).toLowerCase() : "";

        const isSelected = state.selected && state.selected.kind === "span" && state.selected.id === sp.span_id;
        const cardClasses = [
          "span-card",
          isSelected ? "selected" : "",
          sigLower === "fire" ? "signal-fire" : "",
          sigLower === "kill" ? "signal-kill" : "",
        ]
          .filter(Boolean)
          .join(" ");

        const takePillsHtml = takes
          .map((tk) => {
            const active = tk.id === sp.take_id;
            const tkCls = [
              "take-pill",
              active ? "active" : "",
              active && isOverridden && tk.id !== persistedTakeId ? "overridden" : "",
            ]
              .filter(Boolean)
              .join(" ");
            return `
              <button type="button" class="${tkCls}" data-span="${escapeHtml(sp.span_id)}" data-take="${escapeHtml(tk.id)}" title="Switch ${escapeHtml(sp.span_id)} to take ${escapeHtml(tk.id)} (${tk.duration_seconds.toFixed(2)}s)">
                <span>${escapeHtml(tk.id)}</span>
                <span class="take-dur">${tk.duration_seconds.toFixed(1)}s</span>
              </button>
            `;
          })
          .join("");

        const nodeChipsHtml = (sp.nodes || [])
          .slice(0, 3)
          .map((n) => {
            const lbl = n.kind === "op" && n.op_name ? n.op_name : n.kind;
            return `<span class="node-chip">${escapeHtml(lbl)}</span>`;
          })
          .join("");

        return `
          <div class="span-block" style="left: ${leftPct.toFixed(4)}%; width: ${widthPct.toFixed(4)}%;">
            <div class="${cardClasses}" data-select-span="${escapeHtml(sp.span_id)}" style="--span-accent: ${accentColor};">
              <div class="span-head">
                <div class="span-tags">
                  <span class="role-pill">${actId ? `${escapeHtml(actId)} · ` : ""}${escapeHtml(role)}</span>
                  ${sigTag ? `<span class="signal-badge ${escapeHtml(sigLower)}" title="${escapeHtml(sigNote || sigTag)}">${sigLower === "fire" ? "🔥 " : ""}${escapeHtml(sigTag)}</span>` : ""}
                </div>
                <span class="span-time mono">${startSec.toFixed(2)}→${endSec.toFixed(2)}s</span>
              </div>

              <div>
                <div class="span-id-row">
                  <span class="span-id mono">${escapeHtml(sp.span_id)}</span>
                  <span class="span-time mono">${formatRat(sp.duration)}</span>
                </div>
                ${sp.meta && sp.meta.intent ? `<div class="span-intent" title="${escapeHtml(sp.meta.intent)}">${escapeHtml(sp.meta.intent)}</div>` : ""}
              </div>

              <div class="span-footer">
                <div class="take-pills">${takePillsHtml}</div>
                <div class="node-chips">${nodeChipsHtml}</div>
              </div>
            </div>
          </div>
        `;
      })
      .join("");

    spansLane.querySelectorAll(".take-pill").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        selectTake(btn.dataset.span, btn.dataset.take);
      });
    });

    spansLane.querySelectorAll("[data-select-span]").forEach((card) => {
      card.addEventListener("click", () => {
        state.selected = { kind: "span", id: card.dataset.selectSpan };
        state.activeTab = "selection";
        renderAll();
      });
    });

    // 4. Constraint-Anchored Overlays Track
    $("overlays-count").textContent = String(plan.overlays.length);
    const overlaysLane = $("overlays-lane");
    if (plan.overlays.length === 0) {
      overlaysLane.innerHTML = `<div class="muted" style="padding: 18px 14px; font-size: 12px;">No active overlays on this branch.</div>`;
    } else {
      // Sort high layers (visual graphics) on top, negative layers (music beds) below
      const sorted = [...plan.overlays].sort((a, b) => b.layer - a.layer || a.overlay_id.localeCompare(b.overlay_id));
      overlaysLane.innerHTML = sorted
        .map((ov) => {
          const startSec = ratToSec(ov.start);
          const endSec = ratToSec(ov.end);
          const leftPct = (startSec / totalSec) * 100;
          const widthPct = Math.max(2, ((endSec - startSec) / totalSec) * 100);
          const spec = state.overlaysSpecById.get(ov.overlay_id);

          let badgeText = "SPAN-LOCKED";
          let badgeCls = "span-locked";
          let cardMod = "span-edge";
          let anchorHint = spec ? `${spec.start_ref_span_id}.${spec.start_edge}` : "span edge";

          if (ov.anchor_source === "event") {
            badgeText = "WORD-LOCKED";
            badgeCls = "word-locked";
            cardMod = "";
            if (spec && spec.start_event_label) {
              const off = spec.start_offset_seconds;
              const offStr = off ? ` ${off > 0 ? "+" : ""}${off.toFixed(2)}s` : "";
              anchorHint = `"${spec.start_event_label}" (${spec.start_event_id})${offStr}`;
            }
          } else if (ov.anchor_source === "fallback") {
            badgeText = "FALLBACK";
            badgeCls = "fallback";
            cardMod = "fallback";
            anchorHint = "event trimmed → fallback offset";
          }

          const nodeDesc = summarizeNode(ov.node);
          const isSelected = state.selected && state.selected.kind === "overlay" && state.selected.id === ov.overlay_id;

          return `
            <div class="overlay-row-slot">
              <div class="overlay-block" style="left: ${leftPct.toFixed(4)}%; width: ${widthPct.toFixed(4)}%;">
                <div class="overlay-card ${cardMod} ${isSelected ? "selected" : ""}" data-select-overlay="${escapeHtml(ov.overlay_id)}" title="${escapeHtml(ov.overlay_id)} · ${escapeHtml(anchorHint)}">
                  <div class="overlay-top">
                    <span class="anchor-badge ${badgeCls}">${badgeText}</span>
                    <span class="overlay-title">${escapeHtml(ov.overlay_id)}</span>
                    <span class="mono muted" style="font-size: 10px; margin-left: auto;">L${ov.layer >= 0 ? "+" : ""}${ov.layer}</span>
                  </div>
                  <div class="overlay-sub">
                    <span>${escapeHtml(anchorHint)} · ${escapeHtml(nodeDesc)}</span>
                    <span class="mono">${startSec.toFixed(2)}→${endSec.toFixed(2)}s</span>
                  </div>
                </div>
              </div>
            </div>
          `;
        })
        .join("");

      overlaysLane.querySelectorAll("[data-select-overlay]").forEach((card) => {
        card.addEventListener("click", () => {
          state.selected = { kind: "overlay", id: card.dataset.selectOverlay };
          state.activeTab = "selection";
          renderAll();
        });
      });
    }

    updateTimelinePlayhead();
  }

  function renderRisingActionCurve(spans, totalSec) {
    const svg = $("rising-action-svg");
    const overlay = $("curve-points-overlay");
    const W = 1000;
    const H = 124;
    const padTop = 18;
    const padBottom = 18;
    const usableH = H - padTop - padBottom;

    const points = spans.map((sp) => {
      const startSec = ratToSec(sp.start);
      const endSec = ratToSec(sp.end);
      const midFrac = ((startSec + endSec) * 0.5) / totalSec;
      const val =
        sp.meta && typeof sp.meta.rising_action === "number"
          ? Math.max(0, Math.min(10, sp.meta.rising_action))
          : 5.0;
      const x = midFrac * W;
      const y = padTop + (1 - val / 10) * usableH;
      return { sp, midFrac, val, x, y };
    });

    if (points.length === 0) {
      svg.innerHTML = "";
      overlay.innerHTML = "";
      return;
    }

    // Build smooth cubic spline from left edge through all span midpoints to right edge
    const anchorPts = [
      { x: 0, y: Math.min(H - padBottom, points[0].y + 18) },
      ...points.map((p) => ({ x: p.x, y: p.y })),
      { x: W, y: points[points.length - 1].y },
    ];

    let lineD = `M ${anchorPts[0].x.toFixed(2)} ${anchorPts[0].y.toFixed(2)}`;
    for (let i = 0; i < anchorPts.length - 1; i++) {
      const p0 = anchorPts[i];
      const p1 = anchorPts[i + 1];
      const cx = (p0.x + p1.x) * 0.5;
      lineD += ` C ${cx.toFixed(2)} ${p0.y.toFixed(2)}, ${cx.toFixed(2)} ${p1.y.toFixed(2)}, ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`;
    }
    const areaD = `${lineD} L ${W} ${H} L 0 ${H} Z`;

    // Vertical cut separators aligned to span boundaries
    const cutLines = spans
      .slice(1)
      .map((sp) => {
        const x = (ratToSec(sp.start) / totalSec) * W;
        return `<line x1="${x.toFixed(2)}" y1="0" x2="${x.toFixed(2)}" y2="${H}" stroke="rgba(148,163,184,0.16)" stroke-dasharray="3 4" stroke-width="1" />`;
      })
      .join("");

    svg.innerHTML = `
      <defs>
        <linearGradient id="curveFillGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#ff5a36" stop-opacity="0.34" />
          <stop offset="70%" stop-color="#ff5a36" stop-opacity="0.08" />
          <stop offset="100%" stop-color="#ff5a36" stop-opacity="0.0" />
        </linearGradient>
        <linearGradient id="curveStrokeGrad" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stop-color="#38bdf8" />
          <stop offset="50%" stop-color="#ff5a36" />
          <stop offset="100%" stop-color="#fbbf24" />
        </linearGradient>
      </defs>
      ${cutLines}
      <path d="${areaD}" fill="url(#curveFillGrad)" />
      <path d="${lineD}" fill="none" stroke="url(#curveStrokeGrad)" stroke-width="2.6" vector-effect="non-scaling-stroke" />
    `;

    overlay.innerHTML = points
      .map((p) => {
        const leftPct = p.midFrac * 100;
        const topPct = (p.y / H) * 100;
        const role = p.sp.meta && p.sp.meta.role ? String(p.sp.meta.role) : p.sp.span_id;
        return `
          <div class="curve-node" style="left: ${leftPct.toFixed(3)}%; top: ${topPct.toFixed(3)}%;" data-curve-span="${escapeHtml(p.sp.span_id)}" title="${escapeHtml(p.sp.span_id)} · rising_action = ${p.val}">
            <div class="curve-dot"></div>
            <div class="curve-label">${escapeHtml(role)} · ${p.val.toFixed(1)}</div>
          </div>
        `;
      })
      .join("");

    overlay.querySelectorAll("[data-curve-span]").forEach((el) => {
      el.addEventListener("click", () => {
        state.selected = { kind: "span", id: el.dataset.curveSpan };
        state.activeTab = "selection";
        renderAll();
      });
    });
  }

  function summarizeNode(node) {
    if (!node) return "—";
    if (node.kind === "op") {
      const inner = node.inputs && node.inputs.length > 0 ? ` → ${summarizeNode(node.inputs[0])}` : "";
      return `${node.op_name || "op"}${inner}`;
    }
    if (node.kind === "gen") {
      return `gen${node.lock ? " [LOCKED]" : " [UNLOCKED]"}`;
    }
    if (node.asset_id) return `${node.kind} · ${node.asset_id}`;
    return node.kind;
  }

  function renderWarnings() {
    const banner = $("warnings-banner");
    const warnings = state.plan.warnings || [];
    if (warnings.length === 0) {
      banner.hidden = true;
      return;
    }
    banner.hidden = false;
    banner.innerHTML = `<strong>Resolver warnings (${warnings.length}):</strong> ${warnings.map(escapeHtml).join(" · ")}`;
  }

  function renderInspectorTabs() {
    const { assets, events, locks } = state.inspect;
    $("count-assets").textContent = String(assets.length);
    $("count-events").textContent = String(events.total);
    $("count-locks").textContent = String(locks.total);

    document.querySelectorAll(".tab-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === state.activeTab);
    });
    document.querySelectorAll(".tab-content").forEach((c) => {
      c.classList.toggle("active", c.id === `tab-${state.activeTab}`);
    });

    renderSelectionTab();
    renderAssetsTab();
    renderEventsTab();
    renderLocksTab();
  }

  function renderDagTree(node) {
    const interval =
      node.in && node.out ? `<span class="mono muted">[${ratToSec(node.in).toFixed(2)}s → ${ratToSec(node.out).toFixed(2)}s]</span>` : "";
    const asset = node.asset_id ? `<span class="mono" style="color:#7dd3fc">${escapeHtml(node.asset_id)}</span>` : "";
    const op = node.op_name ? `<span class="mono" style="color:#fde68a">${escapeHtml(node.op_name)}</span>` : "";
    const lockTag = node.lock
      ? `<span class="anchor-badge span-locked" title="Pinned sha256: ${escapeHtml(node.lock.sha256)}">LOCKED ${escapeHtml(node.lock.sha256.slice(0, 8))}</span>`
      : node.kind === "gen"
        ? `<span class="anchor-badge fallback">UNLOCKED</span>`
        : "";
    const paramsStr = node.params && Object.keys(node.params).length > 0 ? JSON.stringify(node.params) : "";
    const childrenHtml = (node.inputs || []).map(renderDagTree).join("");

    return `
      <div class="dag-node">
        <div class="dag-node-head">
          <span class="kind-pill kind-${escapeHtml(node.kind)}">${escapeHtml(node.kind)}</span>
          <span class="mono" style="font-weight:700; color:#fff">${escapeHtml(node.id)}</span>
          ${op}
          ${asset}
          ${interval}
          ${lockTag}
        </div>
        ${paramsStr ? `<div class="mono muted" style="font-size:11px; margin-top:3px;">params: ${escapeHtml(paramsStr)}</div>` : ""}
        ${childrenHtml}
      </div>
    `;
  }

  function renderSelectionTab() {
    const el = $("tab-selection");
    const plan = state.plan;

    let item = null;
    if (state.selected && state.selected.kind === "span") {
      item = plan.spans.find((s) => s.span_id === state.selected.id) || null;
    } else if (state.selected && state.selected.kind === "overlay") {
      item = plan.overlays.find((o) => o.overlay_id === state.selected.id) || null;
    }

    if (!item && plan.spans.length > 0) {
      item = plan.spans[0];
      state.selected = { kind: "span", id: item.span_id };
    }

    if (!item) {
      el.innerHTML = `<div class="muted">Select any span or overlay on the timeline to inspect its computational node DAG and metadata.</div>`;
      return;
    }

    if (state.selected.kind === "span") {
      const sp = item;
      el.innerHTML = `
        <div class="detail-grid">
          <div class="detail-card">
            <h3>Span Node DAG · <span class="mono" style="color:#fff">${escapeHtml(sp.span_id)}</span> (${escapeHtml(sp.take_id)} · ${formatRat(sp.duration)})</h3>
            ${(sp.nodes || []).map(renderDagTree).join("")}
          </div>
          <div class="detail-card">
            <h3>Resolved Span Timing &amp; Open Meta</h3>
            <pre class="json-pre">${escapeHtml(JSON.stringify({
              span_id: sp.span_id,
              take_id: sp.take_id,
              sequence_id: sp.sequence_id,
              start: sp.start,
              end: sp.end,
              duration: sp.duration,
              meta: sp.meta,
              take_meta: sp.take_meta,
            }, null, 2))}</pre>
          </div>
        </div>
      `;
    } else {
      const ov = item;
      const spec = state.overlaysSpecById.get(ov.overlay_id) || null;
      el.innerHTML = `
        <div class="detail-grid">
          <div class="detail-card">
            <h3>Overlay Node DAG · <span class="mono" style="color:#fff">${escapeHtml(ov.overlay_id)}</span> (${escapeHtml(ov.anchor_source)})</h3>
            ${renderDagTree(ov.node)}
          </div>
          <div class="detail-card">
            <h3>Constraint Anchor &amp; Resolved Interval</h3>
            <pre class="json-pre">${escapeHtml(JSON.stringify({
              overlay_id: ov.overlay_id,
              layer: ov.layer,
              anchor_source: ov.anchor_source,
              start: ov.start,
              end: ov.end,
              duration: ov.duration,
              constraint_spec: spec,
            }, null, 2))}</pre>
          </div>
        </div>
      `;
    }
  }

  function renderAssetsTab() {
    const el = $("tab-assets");
    const assets = state.inspect.assets || [];
    if (assets.length === 0) {
      el.innerHTML = `<div class="muted">No assets registered.</div>`;
      return;
    }

    el.innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th>Asset ID</th>
            <th>Kind</th>
            <th>Source / Embedded Blob</th>
            <th>Specs</th>
            <th>Hash</th>
          </tr>
        </thead>
        <tbody>
          ${assets
            .map((a) => {
              const source = a.blob_sha256
                ? `<span class="anchor-badge word-locked">EMBEDDED BLOB</span> <span class="mono">${escapeHtml(a.blob_mime || "")} (${formatBytes(a.blob_byte_length)})</span>`
                : `<span class="mono">${escapeHtml(a.uri || "—")}</span>${a.proxy_uri ? `<div class="mono muted" style="font-size:11px">proxy: ${escapeHtml(a.proxy_uri)}</div>` : ""}`;
              const specs = [];
              if (a.width && a.height) specs.push(`${a.width}×${a.height}`);
              if (a.fps) specs.push(`${ratToSec(a.fps).toFixed(3)}fps`);
              if (a.sample_rate) specs.push(`${a.sample_rate}Hz ${a.channels || 1}ch`);
              if (a.engine) specs.push(`engine:${a.engine}`);
              if (a.duration_seconds != null) specs.push(`${a.duration_seconds.toFixed(2)}s`);
              const hash = a.sha256 ? a.sha256.slice(0, 12) + "…" : "—";
              return `
                <tr>
                  <td class="mono" style="font-weight:700; color:#fff">${escapeHtml(a.id)}</td>
                  <td><span class="kind-pill kind-${escapeHtml(a.kind === "code" ? "code" : "media")}">${escapeHtml(a.kind)}</span></td>
                  <td>${source}</td>
                  <td class="mono muted">${escapeHtml(specs.join(" · ") || "—")}</td>
                  <td class="mono muted">${escapeHtml(hash)}</td>
                </tr>
              `;
            })
            .join("")}
        </tbody>
      </table>
    `;
  }

  function renderEventsTab() {
    const el = $("tab-events");
    const evs = state.inspect.events;
    const kindSummary = Object.entries(evs.by_kind || {})
      .map(([k, v]) => `<span class="node-chip">${escapeHtml(k)}: ${v}</span>`)
      .join(" ");

    if (!evs.items || evs.items.length === 0) {
      el.innerHTML = `<div class="muted">No indexed events in this .cut container.</div>`;
      return;
    }

    el.innerHTML = `
      <div style="margin-bottom:10px; display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
        <span class="eyebrow">Indexed Events (${evs.total})</span>
        ${kindSummary}
      </div>
      <table class="data-table">
        <thead>
          <tr>
            <th>Event ID</th>
            <th>Asset</th>
            <th>Kind</th>
            <th>Label</th>
            <th>Source Interval (Exact Rational)</th>
          </tr>
        </thead>
        <tbody>
          ${evs.items
            .map(
              (e) => `
              <tr>
                <td class="mono" style="font-weight:700; color:#ddd6fe">${escapeHtml(e.id)}</td>
                <td class="mono">${escapeHtml(e.asset_id)}</td>
                <td><span class="node-chip">${escapeHtml(e.kind)}</span></td>
                <td style="font-weight:700; color:#fff">"${escapeHtml(e.label)}"</td>
                <td class="mono muted">${e.in_seconds.toFixed(2)}s → ${e.out_seconds.toFixed(2)}s (${formatRat(e.in)} → ${formatRat(e.out)})</td>
              </tr>
            `
            )
            .join("")}
        </tbody>
      </table>
    `;
  }

  function renderLocksTab() {
    const el = $("tab-locks");
    const locks = state.inspect.locks;

    const statusBar = `
      <div class="lock-status-bar ${locks.all_gen_locked ? "" : "warn"}">
        <strong>${locks.all_gen_locked ? "Bit-Reproducible: All generative nodes are pinned in locks." : `Warning: ${locks.unlocked_gen_nodes.length} unlocked gen node(s): ${locks.unlocked_gen_nodes.join(", ")}`}</strong>
        <span class="mono">${locks.locked_gen_nodes}/${locks.total_gen_nodes} gen nodes locked · ${locks.total} total lock entries</span>
      </div>
    `;

    if (!locks.entries || locks.entries.length === 0) {
      el.innerHTML = statusBar + `<div class="muted">No lock entries recorded yet.</div>`;
      return;
    }

    el.innerHTML =
      statusBar +
      `
      <table class="data-table">
        <thead>
          <tr>
            <th>Node ID</th>
            <th>Cached URI / Blob</th>
            <th>Output SHA-256</th>
            <th>Input Hash</th>
            <th>Locked At</th>
          </tr>
        </thead>
        <tbody>
          ${locks.entries
            .map(
              (l) => `
              <tr>
                <td class="mono" style="font-weight:700; color:#99f6e4">${escapeHtml(l.node_id)}</td>
                <td class="mono">${escapeHtml(l.cached_uri || (l.blob_sha256 ? `blob:${l.blob_sha256.slice(0, 12)}…` : "—"))}</td>
                <td class="mono muted" title="${escapeHtml(l.sha256)}">${escapeHtml(l.sha256.slice(0, 16))}…</td>
                <td class="mono muted" title="${escapeHtml(l.input_hash)}">${escapeHtml(l.input_hash.slice(0, 16))}…</td>
                <td class="mono muted">${escapeHtml(l.locked_at)}</td>
              </tr>
            `
            )
            .join("")}
        </tbody>
      </table>
    `;
  }

  // =========================================================================
  // Web Audio RAM Audition Player + Interactive Waveform Scrubber
  // =========================================================================

  function ensureAudioContext() {
    if (!state.audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      state.audioCtx = new AC();
    }
    if (state.audioCtx.state === "suspended") {
      state.audioCtx.resume();
    }
    return state.audioCtx;
  }

  function stopSourceOnly() {
    if (state.audioSource) {
      try {
        state.audioSource.onended = null;
        state.audioSource.stop();
        state.audioSource.disconnect();
      } catch {
        // already stopped
      }
      state.audioSource = null;
    }
    state.audioPlaying = false;
    if (state.rafId != null) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    updateTransportButtons();
  }

  function currentAudioTime() {
    if (!state.audioBuffer) return 0;
    if (state.audioPlaying && state.audioCtx) {
      return Math.min(state.audioBuffer.duration, state.audioOffsetSec + (state.audioCtx.currentTime - state.audioStartCtxTime));
    }
    return Math.min(state.audioBuffer.duration, state.audioOffsetSec);
  }

  function playFrom(offsetSec) {
    if (!state.audioBuffer) return;
    const ctx = ensureAudioContext();
    stopSourceOnly();

    const clamped = Math.max(0, Math.min(state.audioBuffer.duration - 0.001, offsetSec));
    const src = ctx.createBufferSource();
    src.buffer = state.audioBuffer;
    src.connect(ctx.destination);
    src.onended = () => {
      if (state.audioSource === src) {
        state.audioSource = null;
        state.audioPlaying = false;
        state.audioOffsetSec = 0;
        if (state.rafId != null) {
          cancelAnimationFrame(state.rafId);
          state.rafId = null;
        }
        updateTransportButtons();
        updatePlayheadReadout();
        updateTimelinePlayhead();
        drawWaveform();
      }
    };

    state.audioSource = src;
    state.audioOffsetSec = clamped;
    state.audioStartCtxTime = ctx.currentTime;
    state.audioPlaying = true;
    src.start(0, clamped);

    updateTransportButtons();
    tickPlayback();
  }

  function togglePlayPause() {
    if (!state.audioBuffer) {
      auditionAudio();
      return;
    }
    if (state.audioPlaying) {
      state.audioOffsetSec = currentAudioTime();
      stopSourceOnly();
      updatePlayheadReadout();
      updateTimelinePlayhead();
      drawWaveform();
    } else {
      playFrom(state.audioOffsetSec >= state.audioBuffer.duration - 0.02 ? 0 : state.audioOffsetSec);
    }
  }

  function stopPlayback() {
    stopSourceOnly();
    state.audioOffsetSec = 0;
    updatePlayheadReadout();
    updateTimelinePlayhead();
    drawWaveform();
  }

  function tickPlayback() {
    updatePlayheadReadout();
    updateTimelinePlayhead();
    drawWaveform();
    if (state.audioPlaying) {
      state.rafId = requestAnimationFrame(tickPlayback);
    }
  }

  function updateTransportButtons() {
    const hasAudio = Boolean(state.audioBuffer);
    $("btn-play-pause").disabled = !hasAudio;
    $("btn-stop").disabled = !hasAudio;
    $("play-pause-glyph").textContent = state.audioPlaying ? "❚❚" : "▶";
  }

  function updatePlayheadReadout() {
    const dur = state.audioBuffer ? state.audioBuffer.duration : state.plan ? state.plan.duration_seconds : 0;
    const cur = currentAudioTime();
    $("playhead-readout").textContent = `${formatTimecode(cur)} / ${formatTimecode(dur)}`;
  }

  function updateTimelinePlayhead() {
    const ph = $("timeline-playhead");
    if (!state.plan || (!state.audioBuffer && !state.audioPlaying)) {
      ph.style.display = "none";
      return;
    }
    const dur = Math.max(0.001, state.plan.duration_seconds);
    const cur = currentAudioTime();
    const frac = Math.max(0, Math.min(1, cur / dur));
    ph.style.display = "block";
    ph.style.left = `calc(${(frac * 100).toFixed(4)}% * (1 - (var(--track-label-w) / 100%)))`;
    // Position relative to the lane area cleanly using actual lane rect
    const lane = $("timeline-ruler");
    const stage = $("timeline-stage");
    if (lane && stage) {
      const laneRect = lane.getBoundingClientRect();
      const stageRect = stage.getBoundingClientRect();
      const px = (laneRect.left - stageRect.left) + frac * laneRect.width;
      ph.style.marginLeft = "0px";
      ph.style.left = `${px.toFixed(1)}px`;
    }
  }

  function computePeaks(audioBuffer, buckets = 320) {
    const chCount = audioBuffer.numberOfChannels;
    const len = audioBuffer.length;
    const peaks = new Float32Array(buckets);
    const blockSize = Math.max(1, Math.floor(len / buckets));

    for (let b = 0; b < buckets; b++) {
      const start = b * blockSize;
      const end = Math.min(len, start + blockSize);
      let maxVal = 0;
      const stride = Math.max(1, Math.floor((end - start) / 128));
      for (let c = 0; c < chCount; c++) {
        const data = audioBuffer.getChannelData(c);
        for (let i = start; i < end; i += stride) {
          const a = Math.abs(data[i]);
          if (a > maxVal) maxVal = a;
        }
      }
      peaks[b] = maxVal;
    }
    return peaks;
  }

  function drawWaveform() {
    const canvas = $("waveform-canvas");
    const wrap = $("waveform-wrap");
    if (!canvas || !wrap) return;

    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const width = wrap.clientWidth;
    const height = wrap.clientHeight;
    if (width <= 0 || height <= 0) return;

    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }

    const ctx = canvas.getContext("2d");
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);

    // Center zero line
    const midY = height * 0.5;
    ctx.strokeStyle = "rgba(104, 117, 143, 0.22)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(width, midY);
    ctx.stroke();

    const plan = state.plan;
    const dur = state.audioBuffer ? state.audioBuffer.duration : plan ? plan.duration_seconds : 1;

    // Beat cut markers
    if (plan && plan.spans.length > 1) {
      ctx.strokeStyle = "rgba(148, 163, 184, 0.22)";
      ctx.setLineDash([3, 3]);
      for (let i = 1; i < plan.spans.length; i++) {
        const x = (ratToSec(plan.spans[i].start) / Math.max(0.001, dur)) * width;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }

    // Word-locked overlay subtle bottom ribbon
    if (plan && plan.overlays.length > 0) {
      for (const ov of plan.overlays) {
        if (ov.anchor_source !== "event") continue;
        const x0 = (ratToSec(ov.start) / Math.max(0.001, dur)) * width;
        const x1 = (ratToSec(ov.end) / Math.max(0.001, dur)) * width;
        ctx.fillStyle = "rgba(167, 139, 250, 0.22)";
        ctx.fillRect(x0, height - 6, Math.max(2, x1 - x0), 6);
      }
    }

    // Waveform bars
    if (state.audioPeaks) {
      const peaks = state.audioPeaks;
      const curSec = currentAudioTime();
      const progX = (curSec / Math.max(0.001, dur)) * width;
      const barW = width / peaks.length;
      const gap = barW > 3 ? 1 : 0;

      for (let i = 0; i < peaks.length; i++) {
        const x = i * barW;
        const amp = Math.max(0.03, Math.min(1, peaks[i]));
        const barH = amp * (height - 16);
        const y = midY - barH * 0.5;
        ctx.fillStyle = x <= progX ? "#ff5a36" : "rgba(116, 134, 170, 0.55)";
        ctx.fillRect(x, y, Math.max(1, barW - gap), barH);
      }

      // Playhead line
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(progX, 0);
      ctx.lineTo(progX, height);
      ctx.stroke();
    }

    ctx.restore();
  }

  async function auditionAudio() {
    const btn = $("btn-audition");
    btn.disabled = true;
    const prevLabel = btn.innerHTML;
    btn.innerHTML = `<span class="btn-icon">◌</span><span>Compiling in RAM…</span>`;

    try {
      const ctx = ensureAudioContext();
      const qs = buildOverrideQuery();
      const url = qs ? `/api/audio?${qs}` : "/api/audio";
      const res = await fetch(url);
      if (!res.ok) {
        const errObj = await res.json().catch(() => ({}));
        throw new Error(errObj.error || `Audio compile failed (${res.status})`);
      }

      const compileHeader = res.headers.get("X-Cutfile-Compile-Ms");
      const compileMs = compileHeader ? Number.parseFloat(compileHeader) : null;
      state.audioCompileMs = compileMs;

      const arrBuf = await res.arrayBuffer();
      const decoded = await ctx.decodeAudioData(arrBuf.slice(0));

      state.audioBuffer = decoded;
      state.audioPeaks = computePeaks(decoded, 320);
      state.audioStale = false;
      $("waveform-empty").hidden = true;
      $("waveform-stale").hidden = true;

      if (compileMs != null) {
        $("compile-latency").textContent = `${compileMs.toFixed(1)} ms`;
        $("compile-latency-pill").classList.add("fresh");
      }

      playFrom(0);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      btn.innerHTML = prevLabel;
      btn.disabled = false;
    }
  }

  function seekFromPointerEvent(e, el) {
    if (!state.audioBuffer) return;
    const rect = el.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const targetSec = frac * state.audioBuffer.duration;
    if (state.audioPlaying) {
      playFrom(targetSec);
    } else {
      state.audioOffsetSec = targetSec;
      updatePlayheadReadout();
      updateTimelinePlayhead();
      drawWaveform();
    }
  }

  // Wire UI Events
  function bindEvents() {
    $("btn-audition").addEventListener("click", () => auditionAudio());
    $("btn-play-pause").addEventListener("click", () => togglePlayPause());
    $("btn-stop").addEventListener("click", () => stopPlayback());
    $("btn-reset").addEventListener("click", () => resetOverrides());
    $("btn-commit").addEventListener("click", () => commitOverrides());

    // Tabs
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.activeTab = btn.dataset.tab;
        renderInspectorTabs();
      });
    });

    // Interactive waveform scrubbing
    const waveWrap = $("waveform-wrap");
    waveWrap.addEventListener("pointerdown", (e) => {
      if (!state.audioBuffer) {
        auditionAudio();
        return;
      }
      state.isScrubbing = true;
      waveWrap.setPointerCapture(e.pointerId);
      seekFromPointerEvent(e, waveWrap);
    });
    waveWrap.addEventListener("pointermove", (e) => {
      if (!state.isScrubbing) return;
      seekFromPointerEvent(e, waveWrap);
    });
    waveWrap.addEventListener("pointerup", (e) => {
      if (!state.isScrubbing) return;
      state.isScrubbing = false;
      try {
        waveWrap.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    });

    // Click on timeline ruler to scrub
    $("timeline-ruler").addEventListener("click", (e) => {
      if (!state.audioBuffer) return;
      seekFromPointerEvent(e, $("timeline-ruler"));
    });

    // Keyboard shortcuts
    window.addEventListener("keydown", (e) => {
      if (e.code === "Space" && !/INPUT|TEXTAREA|SELECT|BUTTON/.test(document.activeElement?.tagName || "")) {
        e.preventDefault();
        togglePlayPause();
      }
    });

    window.addEventListener("resize", () => {
      if (state.audioBuffer) drawWaveform();
      updateTimelinePlayhead();
    });
  }

  bindEvents();
  loadInitial();
})();
