(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const state = {
    inspect: null,
    plan: null,
    baselineOverlayStarts: {}, // overlay_id -> default start seconds (to show live reflow delta!)
    takeOverrides: {},
    branchOverrides: {},
    nodeOverrides: {},
    segments: [],
    codeOverlays: [],
    words: [],
    revisions: [],
    codeEnabled: true,
    playing: false,
    playhead: 0,
    activeSegIdx: -1,
    activeVideoSlot: 0,
    preloadedSegIdx: -1,
    rafId: null,
    lastRafMs: 0,
    // RAM Audio audition player
    audioCtx: null,
    audioBuffer: null,
    audioSource: null,
    audioPlaying: false,
    // Live 60fps WebGL 3D .cube LUT Grading engine
    activeLutSha: null,
    lutCache: new Map(), // sha -> { size, texData }
    gl: null,
    glProg: null,
    glVidTex: null,
    glLutTex: null,
    glLutSize: 0,
  };

  const vidEls = [null, null];

  function ratToSec(r) {
    if (!r || !Array.isArray(r) || r.length < 2 || !r[1]) return 0;
    return r[0] / r[1];
  }

  function fmtTc(sec) {
    const s = Math.max(0, sec);
    const m = Math.floor(s / 60);
    const rem = s - m * 60;
    return `${String(m).padStart(2, "0")}:${rem.toFixed(2).padStart(5, "0")}`;
  }

  function fmtBytes(n) {
    if (!n) return "0 B";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  function toast(msg) {
    const host = $("toast-host");
    if (!host) return;
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = msg;
    host.appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }

  function overrideQuery() {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(state.takeOverrides)) p.append("take", `${k}:${v}`);
    for (const [k, v] of Object.entries(state.branchOverrides)) p.append("branch", `${k}:${v}`);
    for (const [k, v] of Object.entries(state.nodeOverrides)) p.append("node", `${k}:${v}`);
    const q = p.toString();
    return q ? `?${q}` : "";
  }

  function overrideCount() {
    return (
      Object.keys(state.takeOverrides).length +
      Object.keys(state.branchOverrides).length +
      Object.keys(state.nodeOverrides).length
    );
  }

  function findAsset(assetId) {
    return (state.inspect?.assets || []).find((a) => a.id === assetId) || null;
  }

  function findOverlaySpec(overlayId) {
    return (state.inspect?.overlays_spec || []).find((o) => o.id === overlayId) || null;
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
            sequenceId: span.sequence_id,
            start,
            end,
            duration,
            kind: "video",
            assetId: n.asset_id,
            inSec: ratToSec(n.in),
          };
        }
      }
      if (n.kind === "card") {
        return {
          spanId: span.span_id,
          takeId: span.take_id,
          sequenceId: span.sequence_id,
          start,
          end,
          duration,
          kind: "card",
          cardText: n.params?.text || span.span_id,
          cardBg: n.params?.bg || "#0b0e17",
        };
      }
    }
    return {
      spanId: span.span_id,
      takeId: span.take_id,
      sequenceId: span.sequence_id,
      start,
      end,
      duration,
      kind: "card",
      cardText: span.span_id,
      cardBg: "#0b0e17",
    };
  }

  // ─── Live 60fps WebGL 3D .cube LUT Grading Engine ───────────────────────────
  function parseCubeText(text) {
    let size = 0;
    const vals = [];
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      if (line.startsWith("LUT_3D_SIZE")) {
        size = Number.parseInt(line.split(/\s+/)[1], 10);
        continue;
      }
      if (/^[A-Z_]+/.test(line)) continue;
      const parts = line.split(/\s+/);
      if (parts.length >= 3) {
        vals.push(Number.parseFloat(parts[0]), Number.parseFloat(parts[1]), Number.parseFloat(parts[2]));
      }
    }
    if (!size || vals.length < size * size * size * 3) return null;
    // Pack N x N x N (R fastest, then G, then B) into 2D texture width=(N*N), height=N (slices side by side by B)
    const texData = new Uint8Array(size * size * size * 4);
    for (let b = 0; b < size; b++) {
      for (let g = 0; g < size; g++) {
        for (let r = 0; r < size; r++) {
          const srcIdx = ((b * size + g) * size + r) * 3;
          const x = b * size + r;
          const y = g;
          const dstIdx = (y * (size * size) + x) * 4;
          texData[dstIdx] = Math.max(0, Math.min(255, Math.round(vals[srcIdx] * 255)));
          texData[dstIdx + 1] = Math.max(0, Math.min(255, Math.round(vals[srcIdx + 1] * 255)));
          texData[dstIdx + 2] = Math.max(0, Math.min(255, Math.round(vals[srcIdx + 2] * 255)));
          texData[dstIdx + 3] = 255;
        }
      }
    }
    return { size, texData };
  }

  function initGradeGl() {
    if (state.gl) return true;
    const canvas = $("grade-canvas");
    if (!canvas) return false;
    const gl = canvas.getContext("webgl", { alpha: false, antialias: false, preserveDrawingBuffer: false });
    if (!gl) return false;

    const vsSrc = `
      attribute vec2 a_pos;
      varying vec2 v_uv;
      void main() {
        v_uv = vec2(a_pos.x * 0.5 + 0.5, 0.5 - a_pos.y * 0.5);
        gl_Position = vec4(a_pos, 0.0, 1.0);
      }
    `;
    const fsSrc = `
      precision mediump float;
      varying vec2 v_uv;
      uniform sampler2D u_video;
      uniform sampler2D u_lut;
      uniform float u_lutSize;

      vec3 sampleLut(vec3 c) {
        float N = u_lutSize;
        float maxIdx = N - 1.0;
        float bSlice = clamp(c.b, 0.0, 1.0) * maxIdx;
        float b0 = floor(bSlice);
        float b1 = min(maxIdx, b0 + 1.0);
        float bf = bSlice - b0;

        float rOff = (0.5 + clamp(c.r, 0.0, 1.0) * maxIdx) / N;
        float vCoord = (0.5 + clamp(c.g, 0.0, 1.0) * maxIdx) / N;
        float u0 = (b0 + rOff) / N;
        float u1 = (b1 + rOff) / N;

        vec3 c0 = texture2D(u_lut, vec2(u0, vCoord)).rgb;
        vec3 c1 = texture2D(u_lut, vec2(u1, vCoord)).rgb;
        return mix(c0, c1, bf);
      }

      void main() {
        vec4 src = texture2D(u_video, v_uv);
        vec3 graded = sampleLut(src.rgb);
        gl_FragColor = vec4(graded, 1.0);
      }
    `;

    const compile = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      return sh;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, vsSrc));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fsSrc));
    gl.linkProgram(prog);
    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "a_pos");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    const makeTex = () => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      return t;
    };

    state.gl = gl;
    state.glProg = prog;
    state.glVidTex = makeTex();
    state.glLutTex = makeTex();
    return true;
  }

  async function syncActiveColorLut() {
    const lutOv = (state.plan?.overlays || []).find(
      (o) => o.node?.kind === "op" && o.node?.op_name === "color.lut" && o.node?.asset_id
    );
    const canvas = $("grade-canvas");
    if (!lutOv) {
      state.activeLutSha = null;
      if (canvas) canvas.hidden = true;
      return;
    }

    const asset = findAsset(lutOv.node.asset_id);
    if (!asset?.blob_sha256) {
      state.activeLutSha = null;
      if (canvas) canvas.hidden = true;
      return;
    }

    if (!initGradeGl()) return;

    let parsed = state.lutCache.get(asset.blob_sha256);
    if (!parsed) {
      const res = await fetch(`/api/blob/${encodeURIComponent(asset.blob_sha256)}`);
      if (!res.ok) return;
      parsed = parseCubeText(await res.text());
      if (!parsed) return;
      state.lutCache.set(asset.blob_sha256, parsed);
    }

    const gl = state.gl;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, state.glLutTex);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      parsed.size * parsed.size,
      parsed.size,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      parsed.texData
    );
    state.glLutSize = parsed.size;
    state.activeLutSha = asset.blob_sha256;
    if (canvas) canvas.hidden = false;
    drawGradedVideoFrame();
  }

  function drawGradedVideoFrame() {
    const canvas = $("grade-canvas");
    if (!state.activeLutSha || !state.gl || !canvas) return;
    const seg = state.segments[state.activeSegIdx];
    if (!seg || seg.kind !== "video") {
      canvas.hidden = true;
      return;
    }
    const v = vidEls[state.activeVideoSlot];
    if (!v || v.readyState < 2 || !v.videoWidth) return;
    canvas.hidden = false;

    if (canvas.width !== v.videoWidth || canvas.height !== v.videoHeight) {
      canvas.width = v.videoWidth;
      canvas.height = v.videoHeight;
      state.gl.viewport(0, 0, canvas.width, canvas.height);
    }

    const gl = state.gl;
    gl.useProgram(state.glProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, state.glVidTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, v);
    gl.uniform1i(gl.getUniformLocation(state.glProg, "u_video"), 0);
    gl.uniform1i(gl.getUniformLocation(state.glProg, "u_lut"), 1);
    gl.uniform1f(gl.getUniformLocation(state.glProg, "u_lutSize"), state.glLutSize);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  // ─── Live Embedded Code Overlays (60fps Transparent Sandboxed Iframes) ──────
  function mountCodeOverlays(cacheBust = "") {
    const layer = $("code-layer");
    if (!layer) return;
    layer.innerHTML = "";
    state.codeOverlays = [];

    for (const ov of state.plan?.overlays || []) {
      if (ov.node?.kind !== "code" || !ov.node.asset_id) continue;
      const asset = findAsset(ov.node.asset_id);
      if (!asset?.blob_sha256) continue;

      const iframe = document.createElement("iframe");
      iframe.className = "code-frame";
      iframe.setAttribute("sandbox", "allow-scripts allow-same-origin");
      iframe.src = `/api/blob/${encodeURIComponent(asset.blob_sha256)}${cacheBust ? `?v=${cacheBust}` : ""}`;

      const entry = {
        id: ov.overlay_id,
        assetId: ov.node.asset_id,
        blobSha: asset.blob_sha256,
        start: ratToSec(ov.start),
        end: ratToSec(ov.end),
        duration: ratToSec(ov.duration),
        startTuple: ov.start,
        anchorSource: ov.anchor_source,
        params: ov.node.params || {},
        iframe,
        ready: false,
      };
      iframe.addEventListener("load", () => {
        entry.ready = true;
        renderCodeAt(state.playhead);
      });
      layer.appendChild(iframe);
      state.codeOverlays.push(entry);
    }
  }

  function renderCodeAt(t) {
    for (const ov of state.codeOverlays) {
      const visible = state.codeEnabled && t >= ov.start && t <= ov.end;
      ov.iframe.classList.toggle("visible", visible);
      if (visible && ov.ready) {
        try {
          const win = ov.iframe.contentWindow;
          if (win && typeof win.renderFrame === "function") {
            win.renderFrame(Math.max(0, t - ov.start), ov.duration, ov.params);
          }
        } catch {
          // ignore load race
        }
      }
    }
  }

  // ─── Double-Buffered Zero-Stall Video Playback ──────────────────────────────
  function ensureVideoSource(el, assetId) {
    const src = `/api/media/${encodeURIComponent(assetId)}`;
    if (el.dataset.assetId !== assetId) {
      el.dataset.assetId = assetId;
      el.src = src;
      el.load();
    }
  }

  function preloadNext(currIdx) {
    const nextIdx = currIdx + 1;
    if (nextIdx >= state.segments.length || state.preloadedSegIdx === nextIdx) return;
    const nextSeg = state.segments[nextIdx];
    if (nextSeg.kind !== "video") return;

    const standby = vidEls[1 - state.activeVideoSlot];
    ensureVideoSource(standby, nextSeg.assetId);
    standby.pause();
    const doSeek = () => {
      try {
        standby.currentTime = nextSeg.inSec;
      } catch {}
    };
    if (standby.readyState >= 1) doSeek();
    else standby.addEventListener("loadedmetadata", doSeek, { once: true });
    state.preloadedSegIdx = nextIdx;
  }

  function findSegmentAt(t) {
    for (let i = 0; i < state.segments.length; i++) {
      if (t >= state.segments[i].start && t < state.segments[i].end) return i;
    }
    return state.segments.length - 1;
  }

  function activateSegment(segIdx, offsetSec, shouldPlay) {
    if (segIdx < 0 || segIdx >= state.segments.length) return;
    const seg = state.segments[segIdx];
    const slate = $("card-slate");
    $("hud-beat").textContent = `${seg.spanId} · ${seg.takeId}`;

    if (seg.kind === "card") {
      vidEls[0].pause();
      vidEls[1].pause();
      vidEls[0].classList.remove("active");
      vidEls[1].classList.remove("active");
      slate.style.background = seg.cardBg;
      $("card-slate-text").textContent = seg.cardText;
      slate.hidden = false;
      state.activeSegIdx = segIdx;
      preloadNext(segIdx);
      return;
    }

    slate.hidden = true;

    if (state.preloadedSegIdx === segIdx && offsetSec < 0.25) {
      vidEls[state.activeVideoSlot].pause();
      vidEls[state.activeVideoSlot].classList.remove("active");
      state.activeVideoSlot = 1 - state.activeVideoSlot;
      state.preloadedSegIdx = -1;
    }

    const active = vidEls[state.activeVideoSlot];
    const other = vidEls[1 - state.activeVideoSlot];
    other.pause();
    other.classList.remove("active");
    active.classList.add("active");

    ensureVideoSource(active, seg.assetId);
    const target = seg.inSec + Math.max(0, offsetSec);

    const go = () => {
      if (Math.abs(active.currentTime - target) > 0.12) active.currentTime = target;
      active.addEventListener("seeked", drawGradedVideoFrame, { once: true });
      if (shouldPlay) active.play().catch(() => {});
      else {
        active.pause();
        drawGradedVideoFrame();
      }
    };
    if (active.readyState >= 1) go();
    else active.addEventListener("loadedmetadata", go, { once: true });

    state.activeSegIdx = segIdx;
    preloadNext(segIdx);
  }

  function seekTo(t, autoPlay) {
    if (!state.plan || state.segments.length === 0) return;
    stopRamAudio();
    const total = state.plan.duration_seconds || 0;
    const clamped = Math.max(0, Math.min(total - 0.001, t));
    state.playhead = clamped;
    const idx = findSegmentAt(clamped);
    const seg = state.segments[idx];
    const willPlay = autoPlay !== undefined ? autoPlay : state.playing;
    state.playing = willPlay;
    state.preloadedSegIdx = -1;
    activateSegment(idx, clamped - seg.start, willPlay);
    updateTimeUi(clamped);
    syncPlayButtons();
    if (willPlay) startRaf();
  }

  function togglePlay() {
    if (!state.plan || state.segments.length === 0) return;
    if (state.playing) {
      pauseVideo();
    } else {
      stopRamAudio();
      const total = state.plan.duration_seconds || 0;
      if (state.playhead >= total - 0.05) state.playhead = 0;
      state.playing = true;
      const idx = findSegmentAt(state.playhead);
      activateSegment(idx, state.playhead - state.segments[idx].start, true);
      syncPlayButtons();
      startRaf();
    }
  }

  function pauseVideo() {
    state.playing = false;
    vidEls[0]?.pause();
    vidEls[1]?.pause();
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    syncPlayButtons();
  }

  function syncPlayButtons() {
    $("btn-play").textContent = state.playing ? "❚❚ Pause" : "▶ Play";
    $("big-play").classList.toggle("hidden", state.playing);
  }

  function startRaf() {
    if (state.rafId) cancelAnimationFrame(state.rafId);
    state.lastRafMs = performance.now();

    const tick = (now) => {
      if (!state.playing || !state.plan) return;
      const dt = Math.min(0.1, (now - state.lastRafMs) / 1000);
      state.lastRafMs = now;
      const total = state.plan.duration_seconds || 0;
      const seg = state.segments[state.activeSegIdx];

      if (seg) {
        if (seg.kind === "video") {
          const v = vidEls[state.activeVideoSlot];
          if (v && v.readyState >= 2 && !v.paused) {
            state.playhead = seg.start + Math.max(0, v.currentTime - seg.inSec);
          } else {
            state.playhead += dt;
          }
        } else {
          state.playhead += dt;
        }

        if (state.playhead >= seg.end - 0.025) {
          if (state.activeSegIdx + 1 < state.segments.length) {
            const nextIdx = state.activeSegIdx + 1;
            state.playhead = state.segments[nextIdx].start;
            activateSegment(nextIdx, 0, true);
          } else {
            state.playhead = total;
            updateTimeUi(total);
            pauseVideo();
            return;
          }
        }
      }

      updateTimeUi(state.playhead);
      state.rafId = requestAnimationFrame(tick);
    };
    state.rafId = requestAnimationFrame(tick);
  }

  function updateTimeUi(t) {
    if (!state.plan) return;
    const total = Math.max(0.001, state.plan.duration_seconds || 1);
    const pct = Math.max(0, Math.min(100, (t / total) * 100));
    $("scrub-fill").style.width = `${pct}%`;
    $("scrub-thumb").style.left = `${pct}%`;
    $("tc-readout").textContent = `${fmtTc(t)} / ${fmtTc(total)}`;
    $("tl-playhead").style.left = `calc(110px + (100% - 110px) * ${pct / 100})`;
    drawGradedVideoFrame();
    renderCodeAt(t);

    // Highlight active spoken word
    const tokens = $("words-strip").querySelectorAll(".w-tok");
    for (const el of tokens) {
      const s = Number(el.dataset.s);
      const e = Number(el.dataset.e);
      el.classList.toggle("now", t >= s - 0.04 && t <= e + 0.08);
    }
  }

  // ─── Render UI Sections Mapped 1:1 to .cut Primitives ──────────────────────
  function renderTopBar() {
    const ins = state.inspect;
    const plan = state.plan;
    if (!ins || !plan) return;

    $("file-name").textContent = ins.file.basename || ins.file.name || "film.cut";
    $("file-size").textContent = fmtBytes(ins.file.size_bytes);

    const mediaCount = ins.assets.filter((a) => a.kind === "video" || a.kind === "audio" || a.kind === "av").length;
    const codeBlobs = ins.assets.filter((a) => a.kind === "code" && a.blob_sha256).length;
    const blobBytes = typeof ins.blobs?.total_bytes === "number" ? ins.blobs.total_bytes : 0;
    const evCount = ins.events?.total || 0;
    const fps = plan.output.fps;

    $("xray-summary").textContent = `${mediaCount} linked media · ${codeBlobs} embedded code (${fmtBytes(blobBytes)}) · ${evCount} indexed words · ${fps[0]}/${fps[1]} fps`;

    $("dur-tc").textContent = fmtTc(plan.duration_seconds);
    $("dur-rat").textContent = `${plan.duration[0]}/${plan.duration[1]}s`;

    const dirty = overrideCount() > 0;
    $("btn-reset").disabled = !dirty;
    $("btn-commit").disabled = !dirty;
    $("btn-commit").textContent = dirty ? `Save to .cut (${overrideCount()})` : "Saved in .cut";
  }

  function renderControls() {
    const ins = state.inspect;
    const plan = state.plan;
    const list = $("unified-takes");
    if (!list) return;
    list.innerHTML = "";

    const makeTag = (text, color) =>
      `<span class="mono" style="font-size:10px;font-weight:800;padding:2px 6px;border-radius:5px;border:1px solid ${color};color:${color}">${text}</span>`;

    // A. Universal Choice Nodes (Animation / Grade / Audio Take Stacks)
    for (const nc of plan.node_choices || []) {
      const ov = state.codeOverlays.find((o) => {
        const planOv = (plan.overlays || []).find((po) => po.overlay_id === o.id);
        return planOv?.node?.meta?.choice_node_id === nc.choice_node_id;
      });
      const isGradeChoice =
        nc.label.toLowerCase().includes("grade") ||
        nc.label.toLowerCase().includes("lut") ||
        nc.available_takes.every((t) => t.kind === "op");
      const spec = ov ? findOverlaySpec(ov.id) : null;
      const wordLabel = spec?.start_event_label ? `⚓ "${spec.start_event_label}"` : "";
      const baseStart = ov ? state.baselineOverlayStarts[ov.id] : undefined;
      const delta = ov && baseStart !== undefined ? ov.start - baseStart : 0;

      const card = document.createElement("div");
      card.className = "ov-item";
      card.innerHTML = `
        <div class="ov-top">
          <span class="ov-name">${nc.label}</span>
          ${isGradeChoice ? makeTag("COLOR GRADE", "#F59E0B") : makeTag("ANIMATION", "#38BDF8")}
        </div>
        <div class="ov-meta">
          ${wordLabel ? `<span class="mono" style="color:#7dd3fc">${wordLabel}</span>` : ""}
          ${ov ? `<span class="mono">@ ${ov.start.toFixed(2)}s</span>` : isGradeChoice ? `<span class="mono muted">Live 60fps WebGL .cube 3D LUT</span>` : ""}
          ${Math.abs(delta) > 0.01 ? `<span class="reflow-badge">↺ reflowed ${delta > 0 ? "+" : ""}${delta.toFixed(2)}s</span>` : ""}
        </div>
      `;

      const pillRow = document.createElement("div");
      pillRow.className = "pill-row";
      for (const tk of nc.available_takes) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "pill" + (tk.id === nc.active_take_id ? " active" : "");
        b.textContent = tk.label;
        b.addEventListener("click", () => selectNodeTake(nc.choice_node_id, tk.id));
        pillRow.appendChild(b);
      }
      card.appendChild(pillRow);

      if (ov) {
        const btns = document.createElement("div");
        btns.className = "ov-btns";
        const jumpBtn = document.createElement("button");
        jumpBtn.type = "button";
        jumpBtn.className = "ov-mini-btn";
        jumpBtn.textContent = "▶ Jump to cue";
        jumpBtn.addEventListener("click", () => seekTo(Math.max(0, ov.start - 0.8), true));
        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "ov-mini-btn";
        editBtn.textContent = "</> Edit Active Code";
        editBtn.addEventListener("click", () => openCodeEditor(ov.assetId));
        btns.appendChild(jumpBtn);
        btns.appendChild(editBtn);
        card.appendChild(btns);
      }
      list.appendChild(card);
    }

    // B. Beat Takes (Multi-Cam Angles & Trims — only show beats with >1 take)
    for (const sp of ins.spans || []) {
      if ((sp.takes || []).length < 2) continue;
      const activeSpan = plan.spans.find((s) => s.span_id === sp.id);
      if (!activeSpan) continue;

      const card = document.createElement("div");
      card.className = "ov-item";
      card.innerHTML = `
        <div class="ov-top">
          <span class="ov-name">${sp.id}</span>
          ${makeTag("CAMERA / TRIM", "#A78BFA")}
        </div>
      `;
      const row = document.createElement("div");
      row.className = "pill-row";
      for (const tk of sp.takes) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "pill" + (tk.id === activeSpan.take_id ? " active" : "");
        b.textContent = `${tk.id} · ${tk.duration_seconds.toFixed(1)}s`;
        b.addEventListener("click", () => selectTake(sp.id, tk.id));
        row.appendChild(b);
      }
      card.appendChild(row);
      list.appendChild(card);
    }

    // C. Seam Branches (Competing Story Paths / Endings)
    for (const bp of ins.branch_points || []) {
      const active = (plan.branch_choices || []).find((c) => c.branch_point_id === bp.id);
      const activeId = active ? active.branch_id : bp.active_branch_id;

      const card = document.createElement("div");
      card.className = "ov-item";
      card.innerHTML = `
        <div class="ov-top">
          <span class="ov-name">${bp.id}</span>
          ${makeTag("ENDING / PATH", "#FF5A36")}
        </div>
      `;
      const row = document.createElement("div");
      row.className = "pill-row";
      for (const br of bp.branches || []) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "pill branch" + (br.id === activeId ? " active" : "");
        b.textContent = br.meta?.label || br.id;
        b.addEventListener("click", () => selectBranch(bp.id, br.id));
        row.appendChild(b);
      }
      card.appendChild(row);
      list.appendChild(card);
    }

    // D. Other Word-Locked Live Code Overlays (single-take)
    const choiceIds = new Set((plan.node_choices || []).map((c) => c.choice_node_id));
    for (const ov of state.codeOverlays) {
      const planOv = (plan.overlays || []).find((po) => po.overlay_id === ov.id);
      if (planOv?.node?.meta?.choice_node_id && choiceIds.has(planOv.node.meta.choice_node_id)) continue;

      const spec = findOverlaySpec(ov.id);
      const wordLabel = spec?.start_event_label ? `⚓ "${spec.start_event_label}"` : `⚓ ${spec?.start_ref_span_id || "span"}`;
      const baseStart = state.baselineOverlayStarts[ov.id];
      const delta = baseStart !== undefined ? ov.start - baseStart : 0;

      const card = document.createElement("div");
      card.className = "ov-item";
      card.innerHTML = `
        <div class="ov-top">
          <span class="ov-name">${ov.params.title || ov.id}</span>
          ${makeTag("WORD-LOCKED", "#34D399")}
        </div>
        <div class="ov-meta">
          <span class="mono" style="color:#7dd3fc">${wordLabel}</span>
          <span class="mono">@ ${ov.start.toFixed(2)}s</span>
          ${Math.abs(delta) > 0.01 ? `<span class="reflow-badge">↺ reflowed ${delta > 0 ? "+" : ""}${delta.toFixed(2)}s</span>` : ""}
        </div>
      `;
      const btns = document.createElement("div");
      btns.className = "ov-btns";
      const jumpBtn = document.createElement("button");
      jumpBtn.type = "button";
      jumpBtn.className = "ov-mini-btn";
      jumpBtn.textContent = "▶ Jump to cue";
      jumpBtn.addEventListener("click", () => seekTo(Math.max(0, ov.start - 1.0), true));
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "ov-mini-btn";
      editBtn.textContent = "</> Edit Code";
      editBtn.addEventListener("click", () => openCodeEditor(ov.assetId));
      btns.appendChild(jumpBtn);
      btns.appendChild(editBtn);
      card.appendChild(btns);
      list.appendChild(card);
    }
  }

  function renderTimeline() {
    const plan = state.plan;
    const total = Math.max(0.001, plan.duration_seconds || 1);
    const branchSeqIds = new Set((plan.branch_choices || []).map((b) => b.sequence_id));

    // Scrub markers
    const markers = $("scrub-markers");
    markers.innerHTML = "";
    for (let i = 1; i < state.segments.length; i++) {
      const m = document.createElement("div");
      m.className = "scrub-cut";
      m.style.left = `${(state.segments[i].start / total) * 100}%`;
      markers.appendChild(m);
    }
    for (const ov of state.codeOverlays) {
      const b = document.createElement("div");
      b.className = "scrub-code";
      b.style.left = `${(ov.start / total) * 100}%`;
      b.style.width = `${Math.max(1.5, (ov.duration / total) * 100)}%`;
      markers.appendChild(b);
    }

    // Track 1: Spans
    const spansLane = $("tl-spans");
    spansLane.innerHTML = "";
    $("tl-span-count").textContent = `${plan.spans.length} beats`;
    for (const seg of state.segments) {
      const el = document.createElement("div");
      el.className = "tl-span" + (branchSeqIds.has(seg.sequenceId) ? " branch-span" : "");
      el.style.left = `${(seg.start / total) * 100}%`;
      el.style.width = `calc(${(seg.duration / total) * 100}% - 3px)`;
      el.innerHTML = `
        <div class="tl-span-head">
          <span>${seg.spanId}</span>
          <span class="mono muted">${seg.takeId}</span>
        </div>
        <div class="tl-span-sub">${seg.assetId || "card"} · ${seg.duration.toFixed(1)}s</div>
      `;
      spansLane.appendChild(el);
    }

    // Track 2: Overlays
    const ovLane = $("tl-overlays");
    ovLane.innerHTML = "";
    $("tl-ov-count").textContent = `${plan.overlays.length} layers`;
    for (const ov of plan.overlays) {
      const s = ratToSec(ov.start);
      const d = ratToSec(ov.duration);
      const spec = findOverlaySpec(ov.overlay_id);
      const isCode = ov.node?.kind === "code";
      const el = document.createElement("div");
      el.className = "tl-ov" + (isCode ? "" : " audio-ov");
      el.style.left = `${(s / total) * 100}%`;
      el.style.width = `${Math.max(3, (d / total) * 100)}%`;
      const anchorTag = spec?.start_event_label ? `⚓ "${spec.start_event_label}"` : "⚓ span";
      el.textContent = `${anchorTag} · ${ov.node?.params?.title || ov.overlay_id}`;
      ovLane.appendChild(el);
    }
  }

  function renderWordsStrip() {
    const el = $("words-strip");
    $("words-count").textContent = `(${state.words.length} in active cut)`;
    el.innerHTML = "";
    if (state.words.length === 0) {
      el.innerHTML = `<span class="muted small">No speech events indexed for this cut.</span>`;
      return;
    }
    for (const w of state.words) {
      const span = document.createElement("span");
      span.className = "w-tok" + (w.triggers_overlay ? " anchor" : "");
      span.textContent = w.triggers_overlay ? `⚓ ${w.text}` : w.text;
      span.dataset.s = String(w.start);
      span.dataset.e = String(w.end);
      span.addEventListener("click", () => seekTo(Math.max(0, w.start - 0.8), true));
      el.appendChild(span);
    }
  }

  function renderXrayDrawer() {
    const ins = state.inspect;
    const plan = state.plan;
    if (!ins || !plan) return;

    // Assets & Blobs table
    const rows = (ins.assets || [])
      .map((a) => {
        const where = a.blob_sha256
          ? `Embedded BLOB (${fmtBytes(a.blob_byte_length)}) · ${a.blob_sha256.slice(0, 12)}…`
          : `External link → ${a.uri || "—"}`;
        return `<tr><td class="mono">${a.id}</td><td><code>${a.kind}</code></td><td class="mono muted">${where}</td></tr>`;
      })
      .join("");
    $("xpane-assets").innerHTML = `<table class="xray-table"><thead><tr><th>Asset ID</th><th>Kind</th><th>Storage Inside .cut</th></tr></thead><tbody>${rows}</tbody></table>`;

    // Locks
    const locks = ins.locks?.entries || [];
    $("xpane-locks").innerHTML =
      locks.length === 0
        ? `<p class="muted small">No generative lock entries in this file (all nodes are local media or deterministic code).</p>`
        : `<table class="xray-table"><thead><tr><th>Node</th><th>Cached URI / Blob</th><th>SHA-256</th></tr></thead><tbody>${locks
            .map((l) => `<tr><td class="mono">${l.node_id}</td><td class="mono muted">${l.cached_uri || l.blob_sha256 || "—"}</td><td class="mono">${l.sha256.slice(0, 14)}…</td></tr>`)
            .join("")}</tbody></table>`;

    $("xpane-plan").innerHTML = `<pre class="json-pre">${JSON.stringify(plan, null, 2)}</pre>`;
  }

  // ─── API Actions ────────────────────────────────────────────────────────────
  async function fetchResolveAndRefresh(preserveBaseline = true, cacheBust = "") {
    const wasPlaying = state.playing;
    const t0 = performance.now();
    const res = await fetch(`/api/resolve${overrideQuery()}`);
    const plan = await res.json();
    const serverMs = res.headers.get("X-Cutfile-Resolve-Ms") || (performance.now() - t0).toFixed(2);
    $("resolve-ms").textContent = `(resolved in ${serverMs} ms)`;

    state.plan = plan;
    if (!preserveBaseline) {
      state.baselineOverlayStarts = {};
      for (const ov of plan.overlays || []) {
        state.baselineOverlayStarts[ov.overlay_id] = ratToSec(ov.start);
      }
    }
    state.segments = (plan.spans || []).map(extractVisualSegment);
    state.preloadedSegIdx = -1;

    mountCodeOverlays(cacheBust);
    await syncActiveColorLut();
    renderTopBar();
    renderControls();
    renderBranchMap();
    renderTimeline();
    renderXrayDrawer();

    const capRes = await fetch(`/api/captions${overrideQuery()}`);
    if (capRes.ok) {
      const data = await capRes.json();
      state.words = data.words || [];
      renderWordsStrip();
    }

    const clamped = Math.min(state.playhead, Math.max(0, (plan.duration_seconds || 0) - 0.05));
    seekTo(clamped, wasPlaying);
  }

  function renderBranchMap() {
    const panel = $("branch-map-panel");
    const flowEl = $("branch-flow");
    const forksEl = $("branch-forks");
    const durEl = $("branch-path-dur");
    if (!panel || !flowEl || !forksEl || !state.inspect || !state.plan) return;

    const bps = state.inspect.branch_points || [];
    if (bps.length === 0) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;

    const totalSec = state.plan.duration_seconds || 0;
    const activeOverlays = (state.plan.overlays || []).filter((o) => o.overlay_id !== "ov_color_grade");
    if (durEl) {
      durEl.textContent = `· Active Cut: ${totalSec.toFixed(1)}s · ${(state.plan.spans || []).length} scenes · ${activeOverlays.length} word-locked graphics`;
    }

    // Build visual sequence flow strip of the currently resolved timeline
    flowEl.innerHTML = "";
    const resolvedSpans = state.plan.spans || [];
    const activeBpMap = new Map();
    for (const bc of state.plan.branch_choices || []) {
      activeBpMap.set(bc.branch_point_id, bc.branch_id);
    }

    resolvedSpans.forEach((sp, idx) => {
      if (idx > 0) {
        const arr = document.createElement("span");
        arr.className = "bf-arrow";
        arr.textContent = "→";
        flowEl.appendChild(arr);
      }
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "bf-node";
      const sSec = ratToSec(sp.start);
      const dSec = ratToSec(sp.duration);
      const cleanName = sp.span_id.replace(/^b\d+[a-z]?_/, "").replace(/_/g, " ");
      chip.innerHTML = `<span>${cleanName}</span><span class="mono muted">${dSec.toFixed(0)}s</span>`;
      chip.title = `Jump to ${sp.span_id} (${sSec.toFixed(1)}s)`;
      chip.addEventListener("click", () => seekTo(sSec + 0.05, true));
      flowEl.appendChild(chip);
    });

    // Render interactive Fork Cards for every Branch Point
    forksEl.innerHTML = "";
    for (const bp of bps) {
      const isReached = activeBpMap.has(bp.id);
      const activeId = state.branchOverrides[bp.id] || activeBpMap.get(bp.id) || bp.active_branch_id;
      const card = document.createElement("div");
      card.className = "bf-card" + (isReached ? "" : " is-inactive");

      const head = document.createElement("div");
      head.className = "bf-card-head";
      const title = document.createElement("span");
      title.className = "bf-card-title";
      title.textContent = `⑂ ${bp.meta?.label || bp.id}`;
      head.appendChild(title);

      // Find the exact seam timestamp where this branch starts on the current timeline
      let seamTime = 0;
      if (bp.id === "bp_story_cut" && resolvedSpans.length >= 2) {
        seamTime = Math.max(0, ratToSec(resolvedSpans[1].start) - 1.5);
      } else if (bp.id === "seam_closer" && resolvedSpans.length >= 2) {
        seamTime = Math.max(0, ratToSec(resolvedSpans[resolvedSpans.length - 1].start) - 1.5);
      }
      if (isReached) {
        const audBtn = document.createElement("button");
        audBtn.type = "button";
        audBtn.className = "bf-audition-btn";
        audBtn.textContent = `▸ Audition Fork (${seamTime.toFixed(1)}s)`;
        audBtn.addEventListener("click", () => seekTo(seamTime, true));
        head.appendChild(audBtn);
      } else {
        const tag = document.createElement("span");
        tag.className = "mono muted small";
        tag.textContent = "bypassed in current cut";
        head.appendChild(tag);
      }
      card.appendChild(head);

      const pills = document.createElement("div");
      pills.className = "bf-pills";
      let activeNote = bp.meta?.note || bp.meta?.description || "";
      for (const br of bp.branches || []) {
        const btn = document.createElement("button");
        btn.type = "button";
        const isActive = br.id === activeId;
        btn.className = "bf-pill" + (isActive ? " active" : "");
        btn.textContent = br.meta?.label || br.id;
        if (isActive && br.meta?.note) activeNote = br.meta.note;
        btn.addEventListener("click", async () => {
          await selectBranch(bp.id, br.id);
          // Auto-jump near the fork seam if playhead was past the new duration
          if (state.playhead > (state.plan?.duration_seconds || 0) - 0.5) {
            seekTo(Math.max(0, (state.plan?.duration_seconds || 10) - 8), false);
          }
        });
        pills.appendChild(btn);
      }
      card.appendChild(pills);

      if (activeNote) {
        const noteEl = document.createElement("div");
        noteEl.className = "bf-note";
        noteEl.textContent = activeNote;
        card.appendChild(noteEl);
      }
      forksEl.appendChild(card);
    }
  }

  async function selectTake(spanId, takeId) {
    const sp = (state.inspect.spans || []).find((s) => s.id === spanId);
    if (sp && sp.active_take_id === takeId) delete state.takeOverrides[spanId];
    else state.takeOverrides[spanId] = takeId;
    await fetchResolveAndRefresh(true);
  }

  async function selectBranch(bpId, branchId) {
    const bp = (state.inspect.branch_points || []).find((b) => b.id === bpId);
    if (bp && bp.active_branch_id === branchId) delete state.branchOverrides[bpId];
    else state.branchOverrides[bpId] = branchId;
    await fetchResolveAndRefresh(true);
  }

  async function selectNodeTake(choiceNodeId, takeNodeId) {
    state.nodeOverrides[choiceNodeId] = takeNodeId;
    await fetchResolveAndRefresh(true);
  }

  async function resetOverrides() {
    state.takeOverrides = {};
    state.branchOverrides = {};
    state.nodeOverrides = {};
    await fetchResolveAndRefresh(true);
    toast("Reverted to saved .cut state");
  }

  async function commitOverrides() {
    const res = await fetch("/api/commit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        takeOverrides: state.takeOverrides,
        branchOverrides: state.branchOverrides,
        nodeOverrides: state.nodeOverrides,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      toast(`Commit error: ${data.error}`);
      return;
    }
    state.inspect = data.inspect;
    state.takeOverrides = {};
    state.branchOverrides = {};
    state.nodeOverrides = {};
    await fetchResolveAndRefresh(false);
    await fetchRevisions();
    toast("Saved active takes atomically into .cut");
  }

  // ─── History / Undo ─────────────────────────────────────────────────────────
  function fmtRevTime(raw) {
    if (!raw) return "just now";
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return String(raw);
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) {
      return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    }
    return d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  }

  async function fetchRevisions() {
    try {
      const res = await fetch("/api/revisions");
      if (!res.ok) return;
      const data = await res.json();
      state.revisions = Array.isArray(data.revisions) ? data.revisions : [];
      renderHistory();
    } catch {
      // ignore transient network errors
    }
  }

  function renderHistory() {
    const list = $("history-list");
    const countEl = $("history-count");
    const undoBtn = $("btn-undo");
    if (!list) return;

    const revs = state.revisions || [];
    if (countEl) countEl.textContent = revs.length > 0 ? `(${revs.length})` : "";
    if (undoBtn) undoBtn.disabled = revs.length < 2;

    list.innerHTML = "";
    if (revs.length === 0) {
      list.innerHTML = `<div class="muted small">No snapshots yet. Save an edit or click <strong>+ Snapshot</strong>.</div>`;
      return;
    }

    revs.forEach((rev, idx) => {
      const item = document.createElement("div");
      const isLatest = rev.is_current === true || idx === 0;
      item.className = "rev-item" + (isLatest ? " latest" : "");

      const main = document.createElement("div");
      main.className = "rev-main";

      const msg = document.createElement("div");
      msg.className = "rev-msg";
      msg.textContent = rev.message || `Revision ${rev.id}`;
      msg.title = rev.message || String(rev.id);

      const meta = document.createElement("div");
      meta.className = "rev-meta";
      const ts = fmtRevTime(rev.created_at || rev.timestamp);
      const author = rev.author || "human";
      meta.innerHTML = `${isLatest ? `<span class="rev-head-pill">HEAD</span>` : ""}<span>${ts}</span><span>·</span><span class="rev-author">${author}</span>`;

      main.appendChild(msg);
      main.appendChild(meta);

      const restoreBtn = document.createElement("button");
      restoreBtn.type = "button";
      restoreBtn.className = "ov-mini-btn rev-restore-btn";
      restoreBtn.textContent = "Restore";
      restoreBtn.title = `Restore revision ${rev.id}`;
      restoreBtn.addEventListener("click", () => restoreRevision(rev.id, rev.message));

      item.appendChild(main);
      item.appendChild(restoreBtn);
      list.appendChild(item);
    });
  }

  async function applyHistoryReload(data, toastMsg) {
    if (data?.inspect) {
      state.inspect = data.inspect;
    } else {
      const insRes = await fetch("/api/inspect");
      if (insRes.ok) state.inspect = await insRes.json();
    }
    state.takeOverrides = {};
    state.branchOverrides = {};
    state.nodeOverrides = {};
    await fetchResolveAndRefresh(false, String(Date.now()));
    await fetchRevisions();
    toast(toastMsg);
  }

  async function commitSnapshot(note) {
    const message = (note || "").trim() || "Manual snapshot";
    const res = await fetch("/api/revisions/commit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message, author: "human" }),
    });
    const data = await res.json();
    if (!res.ok || data.error) {
      toast(`Snapshot failed: ${data.error || res.statusText}`);
      return;
    }
    await fetchRevisions();
    toast(`Saved snapshot: "${message}"`);
  }

  async function restoreRevision(id, label) {
    const res = await fetch("/api/revisions/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      toast(`Restore failed: ${data.error || res.statusText}`);
      return;
    }
    const revMsg = data.revision?.message || label || id;
    await applyHistoryReload(data, `Restored: "${revMsg}"`);
  }

  async function undoLastRevision() {
    const btn = $("btn-undo");
    if (btn) btn.disabled = true;
    try {
      const res = await fetch("/api/revisions/undo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        toast(`Undo failed: ${data.error || res.statusText}`);
        await fetchRevisions();
        return;
      }
      const revMsg = data.revision?.message || data.revision?.id || "previous revision";
      await applyHistoryReload(data, `Undid to: "${revMsg}"`);
    } catch (err) {
      toast(`Undo error: ${err.message}`);
      await fetchRevisions();
    }
  }

  // ─── RAM Audio Audition (<20ms) ─────────────────────────────────────────────
  function stopRamAudio() {
    if (state.audioSource) {
      try {
        state.audioSource.stop();
      } catch {}
      state.audioSource = null;
    }
    state.audioPlaying = false;
  }

  function drawMiniWave(buf) {
    const canvas = $("mini-wave");
    const w = canvas.clientWidth || 320;
    const h = 44;
    canvas.width = w * 2;
    canvas.height = h * 2;
    const ctx = canvas.getContext("2d");
    ctx.scale(2, 2);
    ctx.clearRect(0, 0, w, h);

    const data = buf.getChannelData(0);
    const step = Math.max(1, Math.floor(data.length / w));
    ctx.fillStyle = "#38bdf8";
    for (let x = 0; x < w; x++) {
      let peak = 0;
      const start = x * step;
      for (let i = 0; i < step && start + i < data.length; i += 8) {
        const a = Math.abs(data[start + i]);
        if (a > peak) peak = a;
      }
      const bh = Math.max(2, peak * (h - 6));
      ctx.fillRect(x, (h - bh) / 2, 1, bh);
    }
  }

  async function auditionRamAudio() {
    pauseVideo();
    stopRamAudio();
    const btn = $("btn-ram-audio");
    btn.textContent = "Compiling RAM PCM…";
    try {
      const res = await fetch(`/api/audio${overrideQuery()}`);
      const ms = res.headers.get("X-Cutfile-Compile-Ms") || "?";
      $("ram-ms").textContent = `${ms} ms`;
      const ab = await res.arrayBuffer();
      if (!state.audioCtx) state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (state.audioCtx.state === "suspended") await state.audioCtx.resume();
      const buf = await state.audioCtx.decodeAudioData(ab);
      state.audioBuffer = buf;
      $("mini-wave-wrap").hidden = false;
      drawMiniWave(buf);

      const src = state.audioCtx.createBufferSource();
      src.buffer = buf;
      src.connect(state.audioCtx.destination);
      src.start(0);
      src.onended = () => {
        state.audioPlaying = false;
        btn.textContent = "⚡ Audition RAM Audio";
      };
      state.audioSource = src;
      state.audioPlaying = true;
      btn.textContent = "■ Stop RAM Audio";
      toast(`Compiled ${buf.duration.toFixed(1)}s stereo audio in RAM (${ms} ms)`);
    } catch (err) {
      toast(`Audio error: ${err.message}`);
      btn.textContent = "⚡ Audition RAM Audio";
    }
  }

  // ─── Render Finished MP4 ────────────────────────────────────────────────────
  async function exportMp4() {
    const btn = $("btn-export");
    const status = $("export-status");
    const linkRow = $("export-link-row");
    btn.disabled = true;
    status.textContent = "Rendering MP4…";
    linkRow.hidden = true;
    try {
      const res = await fetch("/api/render", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          takeOverrides: state.takeOverrides,
          branchOverrides: state.branchOverrides,
          nodeOverrides: state.nodeOverrides,
          profile: "proxy",
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Render failed");
      status.textContent = `Done (${(data.compileMs / 1000).toFixed(1)}s)`;
      linkRow.hidden = false;
      linkRow.innerHTML = `${data.width}×${data.height} (${data.durationSeconds.toFixed(1)}s) → <a href="${data.url}" target="_blank" rel="noopener">Open / Download MP4</a>`;
    } catch (err) {
      status.textContent = `Error: ${err.message}`;
    } finally {
      btn.disabled = false;
    }
  }

  // ─── Live Code Editor Modal (Direct SQLite BLOB Edit Inside .cut!) ─────────
  async function loadCodeAssetIntoEditor(assetId) {
    const asset = findAsset(assetId);
    if (!asset?.blob_sha256) return;
    $("code-modal-title").textContent = `${asset.id} (${asset.engine || "html_canvas"}) · sha256:${asset.blob_sha256.slice(0, 12)}`;
    const res = await fetch(`/api/blob/${encodeURIComponent(asset.blob_sha256)}`);
    $("code-editor").value = await res.text();
  }

  async function openCodeEditor(preferredAssetId) {
    const codeAssets = (state.inspect?.assets || []).filter((a) => a.kind === "code" && a.blob_sha256);
    if (codeAssets.length === 0) {
      toast("No embedded code assets in this .cut file");
      return;
    }
    const sel = $("code-asset-select");
    sel.innerHTML = "";
    for (const a of codeAssets) {
      const opt = document.createElement("option");
      opt.value = a.id;
      opt.textContent = a.id;
      sel.appendChild(opt);
    }
    const chosen = preferredAssetId && codeAssets.some((a) => a.id === preferredAssetId) ? preferredAssetId : codeAssets[0].id;
    sel.value = chosen;
    await loadCodeAssetIntoEditor(chosen);
    $("code-modal").hidden = false;
  }

  async function saveCodeBlob() {
    const assetId = $("code-asset-select").value;
    const html = $("code-editor").value;
    const res = await fetch("/api/blob/update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ assetId, html }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      toast(`Save failed: ${data.error}`);
      return;
    }
    state.inspect = data.inspect;
    mountCodeOverlays(String(Date.now()));
    renderTopBar();
    renderXrayDrawer();
    await fetchRevisions();
    $("code-modal").hidden = true;
    toast(`Updated ${assetId} inside .cut (${fmtBytes(data.byte_length)}) — live overlay reloaded!`);
  }

  // ─── Boot ───────────────────────────────────────────────────────────────────
  async function boot() {
    vidEls[0] = $("vid-a");
    vidEls[1] = $("vid-b");

    $("btn-play").addEventListener("click", togglePlay);
    $("big-play").addEventListener("click", togglePlay);
    $("btn-reset").addEventListener("click", resetOverrides);
    $("btn-commit").addEventListener("click", commitOverrides);
    $("btn-export").addEventListener("click", exportMp4);

    // History / Undo controls
    const snapForm = $("snapshot-form");
    const snapInput = $("snapshot-input");
    const closeSnapForm = () => {
      if (snapForm) snapForm.hidden = true;
      if (snapInput) snapInput.value = "";
    };
    $("btn-snapshot").addEventListener("click", () => {
      if (!snapForm) return;
      snapForm.hidden = !snapForm.hidden;
      if (!snapForm.hidden && snapInput) {
        snapInput.value = "";
        snapInput.focus();
      }
    });
    $("btn-snapshot-cancel").addEventListener("click", closeSnapForm);
    snapInput?.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeSnapForm();
    });
    snapForm?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const note = snapInput ? snapInput.value : "";
      closeSnapForm();
      await commitSnapshot(note);
    });
    $("btn-undo").addEventListener("click", undoLastRevision);

    $("btn-ram-audio").addEventListener("click", () => {
      if (state.audioPlaying) {
        stopRamAudio();
        $("btn-ram-audio").textContent = "⚡ Audition RAM Audio";
      } else {
        auditionRamAudio();
      }
    });

    $("btn-toggle-code").addEventListener("click", () => {
      state.codeEnabled = !state.codeEnabled;
      $("code-layer").classList.toggle("muted-off", !state.codeEnabled);
      $("btn-toggle-code").classList.toggle("active", state.codeEnabled);
      $("btn-toggle-code").textContent = state.codeEnabled ? "Live Code: ON" : "Live Code: OFF";
      renderCodeAt(state.playhead);
    });

    $("btn-open-code").addEventListener("click", () => {
      const visibleOv = state.codeOverlays.find((o) => state.playhead >= o.start && state.playhead <= o.end);
      openCodeEditor(visibleOv?.assetId);
    });
    $("code-asset-select").addEventListener("change", (e) => loadCodeAssetIntoEditor(e.target.value));
    $("btn-save-code").addEventListener("click", saveCodeBlob);
    $("btn-close-code").addEventListener("click", () => ($("code-modal").hidden = true));

    // Scrubbing on transport bar & timeline
    const bindScrub = (el, leftOffsetPx = 0) => {
      el.addEventListener("click", (e) => {
        if (!state.plan) return;
        const r = el.getBoundingClientRect();
        const x = e.clientX - r.left - leftOffsetPx;
        const w = Math.max(1, r.width - leftOffsetPx);
        if (x < 0) return;
        seekTo((x / w) * (state.plan.duration_seconds || 0), state.playing);
      });
    };
    bindScrub($("scrub-wrap"), 0);
    bindScrub($("tl-stage"), 110);

    // X-Ray tabs
    document.querySelectorAll(".xray-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.xtab;
        document.querySelectorAll(".xray-tab").forEach((b) => b.classList.toggle("active", b === btn));
        document.querySelectorAll(".xray-pane").forEach((p) => p.classList.toggle("active", p.id === `xpane-${key}`));
      });
    });

    // Spacebar play/pause (when not typing in code editor or snapshot input)
    window.addEventListener("keydown", (e) => {
      const tag = document.activeElement?.tagName;
      if (e.code === "Space" && tag !== "TEXTAREA" && tag !== "INPUT") {
        e.preventDefault();
        togglePlay();
      }
    });

    // Load initial inspect + plan + revision history
    const insRes = await fetch("/api/inspect");
    state.inspect = await insRes.json();
    await fetchResolveAndRefresh(false);
    await fetchRevisions();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
