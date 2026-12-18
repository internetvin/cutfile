(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const live = {
    inspect: null,
    plan: null,
    takeOverrides: {},
    branchOverrides: {},
    segments: [], // [{ spanId, takeId, start, end, duration, kind: 'video'|'card', assetId, inSec, cardText, cardBg }]
    codeOverlays: [], // [{ id, start, end, duration, blobSha, params, iframe, ready }]
    words: [], // [{ event_id, span_id, text, start, end, triggers_overlay }]
    playing: false,
    playhead: 0,
    activeSegIdx: -1,
    activeVideoSlot: 0, // 0 = vidA, 1 = vidB
    preloadedSegIdx: -1,
    rafId: null,
    lastRafMs: 0,
  };

  const vidEls = [null, null];

  function ratToSec(r) {
    if (!r || !Array.isArray(r) || r.length < 2 || !r[1]) return 0;
    return r[0] / r[1];
  }

  function fmtTc(sec) {
    const s = Math.max(0, sec);
    const mins = Math.floor(s / 60);
    const rem = s - mins * 60;
    return `${String(mins).padStart(2, "0")}:${rem.toFixed(2).padStart(5, "0")}`;
  }

  function buildOverrideQuery() {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(live.takeOverrides)) params.append("take", `${k}:${v}`);
    for (const [k, v] of Object.entries(live.branchOverrides)) params.append("branch", `${k}:${v}`);
    const q = params.toString();
    return q ? `?${q}` : "";
  }

  function findAsset(assetId) {
    if (!live.inspect || !live.inspect.assets) return null;
    return live.inspect.assets.find((a) => a.id === assetId) || null;
  }

  function extractVisualSegment(span) {
    const start = ratToSec(span.start);
    const end = ratToSec(span.end);
    const duration = ratToSec(span.duration);
    for (const n of span.nodes || []) {
      if (n.kind === "media" && n.asset_id) {
        const asset = findAsset(n.asset_id);
        if (asset && (asset.kind === "video" || asset.kind === "av")) {
          return {
            spanId: span.span_id,
            takeId: span.take_id,
            start,
            end,
            duration,
            kind: "video",
            assetId: n.asset_id,
            inSec: ratToSec(n.in),
            meta: span.meta || {},
          };
        }
      }
      if (n.kind === "card") {
        return {
          spanId: span.span_id,
          takeId: span.take_id,
          start,
          end,
          duration,
          kind: "card",
          cardText: (n.params && n.params.text) || span.span_id,
          cardBg: (n.params && n.params.bg) || "#0b0d14",
          meta: span.meta || {},
        };
      }
    }
    return {
      spanId: span.span_id,
      takeId: span.take_id,
      start,
      end,
      duration,
      kind: "card",
      cardText: span.span_id,
      cardBg: "#0b0d14",
      meta: span.meta || {},
    };
  }

  function mountCodeOverlays() {
    const layer = $("live-code-layer");
    if (!layer) return;
    layer.innerHTML = "";
    live.codeOverlays = [];

    for (const ov of live.plan.overlays || []) {
      if (!ov.node || ov.node.kind !== "code" || !ov.node.asset_id) continue;
      const asset = findAsset(ov.node.asset_id);
      if (!asset || !asset.blob_sha256) continue;

      const iframe = document.createElement("iframe");
      iframe.className = "live-code-frame";
      iframe.setAttribute("sandbox", "allow-scripts allow-same-origin");
      iframe.src = `/api/blob/${encodeURIComponent(asset.blob_sha256)}`;

      const entry = {
        id: ov.overlay_id,
        start: ratToSec(ov.start),
        end: ratToSec(ov.end),
        duration: ratToSec(ov.duration),
        blobSha: asset.blob_sha256,
        params: ov.node.params || {},
        iframe,
        ready: false,
      };
      iframe.addEventListener("load", () => {
        entry.ready = true;
        renderActiveOverlaysAt(live.playhead);
      });
      layer.appendChild(iframe);
      live.codeOverlays.push(entry);
    }
  }

  function renderActiveOverlaysAt(t) {
    let anyActive = null;
    for (const ov of live.codeOverlays) {
      const visible = t >= ov.start && t <= ov.end;
      ov.iframe.classList.toggle("visible", visible);
      if (visible) {
        anyActive = ov;
        if (ov.ready) {
          try {
            const win = ov.iframe.contentWindow;
            if (win && typeof win.renderFrame === "function") {
              win.renderFrame(Math.max(0, t - ov.start), ov.duration, ov.params);
            }
          } catch {
            // ignore transient load race
          }
        }
      }
    }
    const hudCode = $("hud-live-code");
    if (hudCode) {
      if (anyActive) {
        hudCode.hidden = false;
        hudCode.textContent = `⚡ LIVE CODE: ${anyActive.params.title || anyActive.params.eyebrow || anyActive.id}`;
      } else {
        hudCode.hidden = true;
      }
    }
  }

  function ensureVideoSource(el, assetId) {
    const targetSrc = `/api/media/${encodeURIComponent(assetId)}`;
    if (el.dataset.assetId !== assetId) {
      el.dataset.assetId = assetId;
      el.src = targetSrc;
      el.load();
    }
  }

  function preloadNextSegment(currIdx) {
    const nextIdx = currIdx + 1;
    if (nextIdx >= live.segments.length) return;
    if (live.preloadedSegIdx === nextIdx) return;
    const nextSeg = live.segments[nextIdx];
    if (nextSeg.kind !== "video") return;

    const standbyIdx = 1 - live.activeVideoSlot;
    const standby = vidEls[standbyIdx];
    if (!standby) return;
    ensureVideoSource(standby, nextSeg.assetId);
    standby.pause();
    const doSeek = () => {
      try {
        standby.currentTime = nextSeg.inSec;
      } catch {
        // wait for metadata
      }
    };
    if (standby.readyState >= 1) doSeek();
    else standby.addEventListener("loadedmetadata", doSeek, { once: true });
    live.preloadedSegIdx = nextIdx;
  }

  function findSegmentAt(t) {
    for (let i = 0; i < live.segments.length; i++) {
      const seg = live.segments[i];
      if (t >= seg.start && t < seg.end) return i;
    }
    return live.segments.length > 0 ? live.segments.length - 1 : -1;
  }

  function activateSegment(segIdx, offsetSec, shouldPlay) {
    if (segIdx < 0 || segIdx >= live.segments.length) return;
    const seg = live.segments[segIdx];
    const slate = $("live-card-slate");
    const slateText = $("live-card-text");
    const hudBeat = $("hud-beat");
    if (hudBeat) {
      const role = seg.meta && seg.meta.role ? ` · ${seg.meta.role}` : "";
      hudBeat.textContent = `${seg.spanId} [${seg.takeId}]${role}`;
    }

    if (seg.kind === "card") {
      vidEls[0].pause();
      vidEls[1].pause();
      vidEls[0].classList.remove("active");
      vidEls[1].classList.remove("active");
      slate.style.background = seg.cardBg || "#0b0d14";
      slateText.textContent = seg.cardText || seg.spanId;
      slate.hidden = false;
      live.activeSegIdx = segIdx;
      preloadNextSegment(segIdx);
      return;
    }

    slate.hidden = true;

    // If standby slot already preloaded this exact segment, flip slots for instant zero-stall cut!
    if (live.preloadedSegIdx === segIdx && offsetSec < 0.25) {
      const prevVid = vidEls[live.activeVideoSlot];
      live.activeVideoSlot = 1 - live.activeVideoSlot;
      prevVid.pause();
      prevVid.classList.remove("active");
      live.preloadedSegIdx = -1;
    }

    const activeVid = vidEls[live.activeVideoSlot];
    const otherVid = vidEls[1 - live.activeVideoSlot];
    otherVid.pause();
    otherVid.classList.remove("active");
    activeVid.classList.add("active");

    ensureVideoSource(activeVid, seg.assetId);
    const targetMediaTime = seg.inSec + Math.max(0, offsetSec);

    const startPlayback = () => {
      if (Math.abs(activeVid.currentTime - targetMediaTime) > 0.12) {
        activeVid.currentTime = targetMediaTime;
      }
      if (shouldPlay) {
        activeVid.play().catch(() => {});
      } else {
        activeVid.pause();
      }
    };

    if (activeVid.readyState >= 1) {
      startPlayback();
    } else {
      activeVid.addEventListener("loadedmetadata", startPlayback, { once: true });
    }

    live.activeSegIdx = segIdx;
    preloadNextSegment(segIdx);
  }

  function seekTo(t, autoPlay) {
    if (!live.plan || live.segments.length === 0) return;
    const total = live.plan.duration_seconds || 0;
    const clamped = Math.max(0, Math.min(total - 0.001, t));
    live.playhead = clamped;
    const idx = findSegmentAt(clamped);
    const seg = live.segments[idx];
    const willPlay = autoPlay !== undefined ? autoPlay : live.playing;
    live.playing = willPlay;
    live.preloadedSegIdx = -1;
    activateSegment(idx, clamped - seg.start, willPlay);
    updateUiForTime(clamped);
    updatePlayButtons();
    if (willPlay) startLoop();
  }

  function togglePlay() {
    if (!live.plan || live.segments.length === 0) return;
    if (live.playing) {
      pausePlayback();
    } else {
      const total = live.plan.duration_seconds || 0;
      if (live.playhead >= total - 0.05) live.playhead = 0;
      live.playing = true;
      const idx = findSegmentAt(live.playhead);
      const seg = live.segments[idx];
      activateSegment(idx, live.playhead - seg.start, true);
      updatePlayButtons();
      startLoop();
    }
  }

  function pausePlayback() {
    live.playing = false;
    vidEls[0]?.pause();
    vidEls[1]?.pause();
    if (live.rafId) {
      cancelAnimationFrame(live.rafId);
      live.rafId = null;
    }
    updatePlayButtons();
  }

  function updatePlayButtons() {
    const btn = $("btn-live-play");
    const big = $("cinema-big-play");
    if (btn) btn.textContent = live.playing ? "❚❚ Pause Film" : "▶ Play Film";
    if (big) big.classList.toggle("hidden", live.playing);
  }

  function startLoop() {
    if (live.rafId) cancelAnimationFrame(live.rafId);
    live.lastRafMs = performance.now();

    const tick = (now) => {
      if (!live.playing || !live.plan) return;
      const dt = Math.min(0.1, (now - live.lastRafMs) / 1000);
      live.lastRafMs = now;

      const total = live.plan.duration_seconds || 0;
      const seg = live.segments[live.activeSegIdx];
      if (seg) {
        if (seg.kind === "video") {
          const activeVid = vidEls[live.activeVideoSlot];
          if (activeVid && activeVid.readyState >= 2 && !activeVid.paused) {
            const mediaElapsed = activeVid.currentTime - seg.inSec;
            live.playhead = seg.start + Math.max(0, mediaElapsed);
          } else {
            live.playhead += dt;
          }
        } else {
          live.playhead += dt;
        }

        // Advance cleanly to next cut at exact boundary
        if (live.playhead >= seg.end - 0.025) {
          if (live.activeSegIdx + 1 < live.segments.length) {
            const nextIdx = live.activeSegIdx + 1;
            const nextSeg = live.segments[nextIdx];
            live.playhead = nextSeg.start;
            activateSegment(nextIdx, 0, true);
          } else {
            live.playhead = total;
            updateUiForTime(total);
            pausePlayback();
            return;
          }
        }
      }

      updateUiForTime(live.playhead);
      live.rafId = requestAnimationFrame(tick);
    };

    live.rafId = requestAnimationFrame(tick);
  }

  function updateUiForTime(t) {
    if (!live.plan) return;
    const total = Math.max(0.001, live.plan.duration_seconds || 1);
    const pct = Math.max(0, Math.min(100, (t / total) * 100));
    const fill = $("cinema-scrub-fill");
    const thumb = $("cinema-scrub-thumb");
    const tc = $("cinema-tc");
    if (fill) fill.style.width = `${pct}%`;
    if (thumb) thumb.style.left = `${pct}%`;
    if (tc) tc.textContent = `${fmtTc(t)} / ${fmtTc(total)}`;

    // Sync the timeline red playhead line too!
    const tlPlayhead = $("timeline-playhead");
    if (tlPlayhead) {
      tlPlayhead.style.display = "block";
      tlPlayhead.style.left = `${pct}%`;
    }

    // Drive 60fps HTML/Canvas overlays
    renderActiveOverlaysAt(t);

    // Highlight active Whisper word in caption bar
    updateActiveWord(t);
  }

  function renderCaptionsBar() {
    const bar = $("live-captions-bar");
    if (!bar) return;
    if (!live.words || live.words.length === 0) {
      bar.innerHTML = `<span class="muted">No indexed speech events for this cut — watch the timeline &amp; live overlays above.</span>`;
      return;
    }
    bar.innerHTML = "";
    for (const w of live.words) {
      const span = document.createElement("span");
      span.className = "cap-word" + (w.triggers_overlay ? " trigger" : "");
      span.textContent = w.text;
      span.dataset.start = String(w.start);
      span.dataset.end = String(w.end);
      if (w.triggers_overlay) {
        span.title = `WORD-LOCKED GRAPHIC TRIGGER (${w.triggers_overlay}) — click to jump here`;
      }
      span.addEventListener("click", () => {
        seekTo(Math.max(0, w.start - 0.8), true);
      });
      bar.appendChild(span);
    }
  }

  function updateActiveWord(t) {
    const bar = $("live-captions-bar");
    if (!bar) return;
    const els = bar.querySelectorAll(".cap-word");
    for (const el of els) {
      const s = Number(el.dataset.start);
      const e = Number(el.dataset.end);
      const isNow = t >= s - 0.04 && t <= e + 0.08;
      el.classList.toggle("active", isNow);
      if (isNow && live.playing) {
        // Keep visible inside bar if overflowing
      }
    }
  }

  function renderScrubMarkers() {
    const container = $("cinema-scrub-markers");
    if (!container || !live.plan) return;
    const total = Math.max(0.001, live.plan.duration_seconds || 1);
    container.innerHTML = "";

    for (let i = 1; i < live.segments.length; i++) {
      const tick = document.createElement("div");
      tick.className = "scrub-cut-tick";
      tick.style.left = `${(live.segments[i].start / total) * 100}%`;
      container.appendChild(tick);
    }
    for (const ov of live.codeOverlays) {
      const bar = document.createElement("div");
      bar.className = "scrub-ov-bar";
      bar.style.left = `${(ov.start / total) * 100}%`;
      bar.style.width = `${Math.max(1.5, (ov.duration / total) * 100)}%`;
      bar.title = `Live Code Graphic: ${ov.id} (${fmtTc(ov.start)} -> ${fmtTc(ov.end)})`;
      container.appendChild(bar);
    }
  }

  function renderDirectorControls() {
    const sw = $("director-switches");
    const jumps = $("director-graphic-jumps");
    if (!sw || !jumps || !live.inspect || !live.plan) return;

    sw.innerHTML = "";

    // 1. Spans that have >1 take
    for (const sp of live.inspect.spans || []) {
      if (!sp.takes || sp.takes.length < 2) continue;
      const activeSpan = live.plan.spans.find((s) => s.span_id === sp.id);
      if (!activeSpan) continue;
      const activeTakeId = activeSpan.take_id;

      const grp = document.createElement("div");
      grp.className = "dir-group";
      const lbl = document.createElement("div");
      lbl.className = "dir-group-label";
      lbl.textContent = `${sp.id} — Switch Take`;
      grp.appendChild(lbl);

      const row = document.createElement("div");
      row.className = "dir-btn-row";
      for (const tk of sp.takes) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "dir-pill" + (tk.id === activeTakeId ? " active" : "");
        btn.textContent = `${tk.id} (${tk.duration_seconds.toFixed(1)}s)`;
        btn.addEventListener("click", () => {
          if (typeof window.__cutfileSelectTake === "function") {
            window.__cutfileSelectTake(sp.id, tk.id);
          }
        });
        row.appendChild(btn);
      }
      grp.appendChild(row);
      sw.appendChild(grp);
    }

    // 2. Seam Branch Points
    for (const bp of live.inspect.branch_points || []) {
      const activeChoice = (live.plan.branch_choices || []).find((c) => c.branch_point_id === bp.id);
      const activeBranchId = activeChoice ? activeChoice.branch_id : bp.active_branch_id;

      const grp = document.createElement("div");
      grp.className = "dir-group";
      const lbl = document.createElement("div");
      lbl.className = "dir-group-label";
      lbl.textContent = `Seam Branch (${bp.id})`;
      grp.appendChild(lbl);

      const row = document.createElement("div");
      row.className = "dir-btn-row";
      for (const br of bp.branches || []) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "dir-pill branch" + (br.id === activeBranchId ? " active" : "");
        const pretty = (br.meta && br.meta.label) || br.id;
        btn.textContent = pretty;
        btn.addEventListener("click", () => {
          if (typeof window.__cutfileSelectBranch === "function") {
            window.__cutfileSelectBranch(bp.id, br.id);
          }
        });
        row.appendChild(btn);
      }
      grp.appendChild(row);
      sw.appendChild(grp);
    }

    // 3. Jump buttons for every active word-locked HTML/Canvas graphic
    jumps.innerHTML = "";
    if (live.codeOverlays.length === 0) {
      jumps.innerHTML = `<span class="muted">No code overlays in this branch.</span>`;
    } else {
      for (const ov of live.codeOverlays) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "jump-btn";
        const label = ov.params.title || ov.params.eyebrow || ov.id;
        btn.textContent = `▶ ${label} @ ${ov.start.toFixed(2)}s`;
        btn.addEventListener("click", () => {
          seekTo(Math.max(0, ov.start - 1.4), true);
        });
        jumps.appendChild(btn);
      }
    }
  }

  async function fetchCaptions() {
    try {
      const res = await fetch(`/api/captions${buildOverrideQuery()}`);
      if (!res.ok) return;
      const data = await res.json();
      live.words = data.words || [];
      renderCaptionsBar();
      updateActiveWord(live.playhead);
    } catch {
      // ignore
    }
  }

  async function handleExportMp4() {
    const btn = $("btn-export-mp4");
    const status = $("export-status");
    const resultEl = $("export-result");
    if (!btn || !status || !resultEl) return;

    btn.disabled = true;
    status.textContent = "Rendering with Chromium + FFmpeg…";
    resultEl.hidden = true;
    try {
      const res = await fetch("/api/render", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          takeOverrides: live.takeOverrides,
          branchOverrides: live.branchOverrides,
          profile: "proxy",
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Render failed");
      status.textContent = `Done in ${(data.compileMs / 1000).toFixed(1)}s (${data.codeRendererUsed})`;
      resultEl.hidden = false;
      resultEl.innerHTML = `Rendered ${data.width}×${data.height} (${data.durationSeconds.toFixed(1)}s) → <a href="${data.url}" target="_blank" rel="noopener">Open / Download MP4</a>`;
    } catch (err) {
      status.textContent = `Error: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      btn.disabled = false;
    }
  }

  function onPlanUpdated(ev) {
    const { inspect, plan, takeOverrides, branchOverrides } = ev.detail;
    const wasPlaying = live.playing;
    live.inspect = inspect;
    live.plan = plan;
    live.takeOverrides = takeOverrides || {};
    live.branchOverrides = branchOverrides || {};
    live.segments = (plan.spans || []).map(extractVisualSegment);
    live.preloadedSegIdx = -1;

    mountCodeOverlays();
    renderScrubMarkers();
    renderDirectorControls();
    fetchCaptions();

    const clamped = Math.min(live.playhead, Math.max(0, (plan.duration_seconds || 0) - 0.05));
    seekTo(clamped, wasPlaying);
  }

  function init() {
    vidEls[0] = $("live-vid-a");
    vidEls[1] = $("live-vid-b");

    $("btn-live-play")?.addEventListener("click", togglePlay);
    $("cinema-big-play")?.addEventListener("click", togglePlay);
    $("btn-export-mp4")?.addEventListener("click", handleExportMp4);

    const scrub = $("cinema-scrub-wrap");
    if (scrub) {
      const scrubAtEvent = (e) => {
        if (!live.plan) return;
        const rect = scrub.getBoundingClientRect();
        const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
        seekTo(frac * (live.plan.duration_seconds || 0), live.playing);
      };
      scrub.addEventListener("click", scrubAtEvent);
    }

    window.addEventListener("cutfile:plan-updated", onPlanUpdated);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
