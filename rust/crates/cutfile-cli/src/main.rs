//! `cutfile-rs` — Native cross-platform CLI for Cutfile (`.cut`) computational films.
//!
//! Subcommands:
//!   cutfile-rs resolve     <file.cut> [--take span=take] [--branch bp=branch] [--node choice=take]
//!   cutfile-rs audio       <file.cut> <out.wav|out.m4a> [--take span=take] [--branch bp=branch] [--node choice=take]
//!   cutfile-rs info        <file.cut> [--take span=take] [--branch bp=branch] [--node choice=take]
//!   cutfile-rs log         <file.cut> [--limit N] [--json]
//!   cutfile-rs commit      <file.cut> -m <message> [--author <author>] [--json]
//!   cutfile-rs checkout    <file.cut> <rev_id> [--json]
//!   cutfile-rs undo        <file.cut> [--json]
//!   cutfile-rs shader-test <out.ppm|out.rgba> [--width W] [--height H] [--t SECONDS] [--duration SECONDS] [--slog3] [--gpu]

use std::env;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Instant;

use cutfile_audio::{compile_audio_in_ram, AudioCompileOptions};
use cutfile_core::{resolve_film, ResolveOptions, Cutfile};
use cutfile_gpu::{render_procedural_card, slog3_to_rec709, CutfileFrameUniforms};

#[derive(Debug, PartialEq)]
enum Command {
    Help,
    Version,
    Resolve {
        file: PathBuf,
        options: ResolveOptions,
    },
    Audio {
        file: PathBuf,
        out: PathBuf,
        options: ResolveOptions,
    },
    Info {
        file: PathBuf,
        options: ResolveOptions,
    },
    Log {
        file: PathBuf,
        limit: usize,
        json: bool,
    },
    Commit {
        file: PathBuf,
        message: String,
        author: String,
        json: bool,
    },
    Checkout {
        file: PathBuf,
        rev_id: String,
        json: bool,
    },
    Undo {
        file: PathBuf,
        json: bool,
    },
    ShaderTest {
        out: PathBuf,
        width: u32,
        height: u32,
        t: f32,
        duration: f32,
        slog3: bool,
        use_gpu: bool,
    },
}

fn usage() -> &'static str {
    "\
cutfile-rs — Cutfile (.cut) Native Computational Film CLI

USAGE:
  cutfile-rs resolve <file.cut> [--take span=take] [--branch bp=branch] [--node choice=take]
  cutfile-rs audio <file.cut> <out.wav|out.m4a> [--take span=take] [--branch bp=branch] [--node choice=take]
  cutfile-rs info <file.cut> [--take span=take] [--branch bp=branch] [--node choice=take]
  cutfile-rs log <file.cut> [--limit N] [--json]
  cutfile-rs commit <file.cut> -m <message> [--author <author>] [--json]
  cutfile-rs checkout <file.cut> <rev_id> [--json]
  cutfile-rs undo <file.cut> [--json]
  cutfile-rs shader-test <out.ppm|out.rgba> [--width W] [--height H] [--t SECONDS] [--duration SECONDS] [--slog3] [--gpu]

OPTIONS:
  --take <span=take>      Override active take for a span in memory (repeatable)
  --branch <bp=branch>    Override active branch for a branch point in memory (repeatable)
  --node <choice=take>    Override active take for a choice node in memory (repeatable)
  -m, --message <MSG>     Revision commit message (for 'commit')
  --author <NAME>         Revision author name (for 'commit')
  -n, --limit <N>         Maximum number of revisions to show (for 'log', default: 20)
  --json                  Output machine-readable JSON (for 'log', 'commit', 'checkout', 'undo')
  --width <W>             Shader test frame width in pixels (default: 640)
  --height <H>            Shader test frame height in pixels (default: 360)
  --t <SECONDS>           Shader evaluation timestamp in seconds (default: 0.0)
  --duration <SECONDS>    Shader total clip duration in seconds (default: 10.0)
  --slog3                 Apply S-Log3 -> Rec.709 color conversion pass after shader
  --gpu                   Execute shader via wgpu hardware backend (requires --features gpu)
  -h, --help              Print help information
  -V, --version           Print version information"
}

fn parse_kv(raw: &str, flag: &str) -> Result<(String, String), String> {
    let Some((k, v)) = raw.split_once('=') else {
        return Err(format!("invalid {flag} value '{raw}': expected key=value"));
    };
    if k.is_empty() || v.is_empty() {
        return Err(format!(
            "invalid {flag} value '{raw}': key and value must be non-empty"
        ));
    }
    Ok((k.to_string(), v.to_string()))
}

fn next_arg(args: &[String], idx: &mut usize, flag: &str) -> Result<String, String> {
    *idx += 1;
    args.get(*idx)
        .cloned()
        .ok_or_else(|| format!("missing value for {flag}"))
}

fn parse_resolve_args(args: &[String]) -> Result<(Vec<String>, ResolveOptions), String> {
    let mut positional = Vec::new();
    let mut options = ResolveOptions::new();
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == "--take" {
            let val = next_arg(args, &mut i, "--take")?;
            let (k, v) = parse_kv(&val, "--take")?;
            options.take_overrides.insert(k, v);
        } else if let Some(val) = a.strip_prefix("--take=") {
            let (k, v) = parse_kv(val, "--take")?;
            options.take_overrides.insert(k, v);
        } else if a == "--branch" {
            let val = next_arg(args, &mut i, "--branch")?;
            let (k, v) = parse_kv(&val, "--branch")?;
            options.branch_overrides.insert(k, v);
        } else if let Some(val) = a.strip_prefix("--branch=") {
            let (k, v) = parse_kv(val, "--branch")?;
            options.branch_overrides.insert(k, v);
        } else if a == "--node" {
            let val = next_arg(args, &mut i, "--node")?;
            let (k, v) = parse_kv(&val, "--node")?;
            options.node_overrides.insert(k, v);
        } else if let Some(val) = a.strip_prefix("--node=") {
            let (k, v) = parse_kv(val, "--node")?;
            options.node_overrides.insert(k, v);
        } else if a.starts_with('-') {
            return Err(format!("unknown option '{a}'"));
        } else {
            positional.push(a.clone());
        }
        i += 1;
    }
    Ok((positional, options))
}

fn parse_args(args: &[String]) -> Result<Command, String> {
    let Some(cmd) = args.first().map(String::as_str) else {
        return Ok(Command::Help);
    };

    if matches!(cmd, "-h" | "--help" | "help") {
        return Ok(Command::Help);
    }
    if matches!(cmd, "-V" | "--version" | "version") {
        return Ok(Command::Version);
    }

    let rest = &args[1..];
    if rest.iter().any(|a| a == "-h" || a == "--help") {
        return Ok(Command::Help);
    }

    match cmd {
        "resolve" => {
            let (pos, options) = parse_resolve_args(rest)?;
            let file = pos
                .first()
                .ok_or_else(|| "missing <file.cut> for 'resolve'".to_string())?;
            if pos.len() > 1 {
                return Err(format!("unexpected extra argument '{}'", pos[1]));
            }
            Ok(Command::Resolve {
                file: PathBuf::from(file),
                options,
            })
        }
        "audio" => {
            let (pos, options) = parse_resolve_args(rest)?;
            let file = pos
                .first()
                .ok_or_else(|| "missing <file.cut> for 'audio'".to_string())?;
            let out = pos
                .get(1)
                .ok_or_else(|| "missing <out.wav|out.m4a> for 'audio'".to_string())?;
            if pos.len() > 2 {
                return Err(format!("unexpected extra argument '{}'", pos[2]));
            }
            Ok(Command::Audio {
                file: PathBuf::from(file),
                out: PathBuf::from(out),
                options,
            })
        }
        "info" => {
            let (pos, options) = parse_resolve_args(rest)?;
            let file = pos
                .first()
                .ok_or_else(|| "missing <file.cut> for 'info'".to_string())?;
            if pos.len() > 1 {
                return Err(format!("unexpected extra argument '{}'", pos[1]));
            }
            Ok(Command::Info {
                file: PathBuf::from(file),
                options,
            })
        }
        "log" => {
            let mut positional = Vec::new();
            let mut limit: usize = 20;
            let mut json = false;
            let mut i = 0;
            while i < rest.len() {
                let a = &rest[i];
                if a == "--limit" || a == "-n" {
                    let val = next_arg(rest, &mut i, a)?;
                    limit = val
                        .parse::<usize>()
                        .map_err(|_| format!("invalid {a} '{val}'"))?;
                } else if let Some(val) = a.strip_prefix("--limit=") {
                    limit = val
                        .parse::<usize>()
                        .map_err(|_| format!("invalid --limit '{val}'"))?;
                } else if a == "--json" {
                    json = true;
                } else if a.starts_with('-') {
                    return Err(format!("unknown option '{a}'"));
                } else {
                    positional.push(a.clone());
                }
                i += 1;
            }
            let file = positional
                .first()
                .ok_or_else(|| "missing <file.cut> for 'log'".to_string())?;
            if positional.len() > 1 {
                return Err(format!("unexpected extra argument '{}'", positional[1]));
            }
            Ok(Command::Log {
                file: PathBuf::from(file),
                limit,
                json,
            })
        }
        "commit" => {
            let mut positional = Vec::new();
            let mut message: Option<String> = None;
            let mut author = String::new();
            let mut json = false;
            let mut i = 0;
            while i < rest.len() {
                let a = &rest[i];
                if a == "-m" || a == "--message" {
                    message = Some(next_arg(rest, &mut i, a)?);
                } else if let Some(val) = a.strip_prefix("--message=") {
                    message = Some(val.to_string());
                } else if let Some(val) = a.strip_prefix("-m=") {
                    message = Some(val.to_string());
                } else if a == "--author" {
                    author = next_arg(rest, &mut i, "--author")?;
                } else if let Some(val) = a.strip_prefix("--author=") {
                    author = val.to_string();
                } else if a == "--json" {
                    json = true;
                } else if a.starts_with('-') {
                    return Err(format!("unknown option '{a}'"));
                } else {
                    positional.push(a.clone());
                }
                i += 1;
            }
            let file = positional
                .first()
                .ok_or_else(|| "missing <file.cut> for 'commit'".to_string())?;
            let msg = match (message, positional.get(1)) {
                (Some(m), None) => m,
                (None, Some(m)) => m.clone(),
                (Some(_), Some(extra)) => {
                    return Err(format!("unexpected extra argument '{extra}'"));
                }
                (None, None) => {
                    return Err("missing commit message (pass -m <message>)".to_string());
                }
            };
            if positional.len() > 2 {
                return Err(format!("unexpected extra argument '{}'", positional[2]));
            }
            if msg.trim().is_empty() {
                return Err("commit message must be non-empty".to_string());
            }
            Ok(Command::Commit {
                file: PathBuf::from(file),
                message: msg,
                author,
                json,
            })
        }
        "checkout" => {
            let mut positional = Vec::new();
            let mut json = false;
            for a in rest {
                if a == "--json" {
                    json = true;
                } else if a.starts_with('-') {
                    return Err(format!("unknown option '{a}'"));
                } else {
                    positional.push(a.clone());
                }
            }
            let file = positional
                .first()
                .ok_or_else(|| "missing <file.cut> for 'checkout'".to_string())?;
            let rev_id = positional
                .get(1)
                .ok_or_else(|| "missing <rev_id> for 'checkout'".to_string())?;
            if positional.len() > 2 {
                return Err(format!("unexpected extra argument '{}'", positional[2]));
            }
            Ok(Command::Checkout {
                file: PathBuf::from(file),
                rev_id: rev_id.clone(),
                json,
            })
        }
        "undo" => {
            let mut positional = Vec::new();
            let mut json = false;
            for a in rest {
                if a == "--json" {
                    json = true;
                } else if a.starts_with('-') {
                    return Err(format!("unknown option '{a}'"));
                } else {
                    positional.push(a.clone());
                }
            }
            let file = positional
                .first()
                .ok_or_else(|| "missing <file.cut> for 'undo'".to_string())?;
            if positional.len() > 1 {
                return Err(format!("unexpected extra argument '{}'", positional[1]));
            }
            Ok(Command::Undo {
                file: PathBuf::from(file),
                json,
            })
        }
        "shader-test" => {
            let mut positional = Vec::new();
            let mut width: u32 = 640;
            let mut height: u32 = 360;
            let mut t: f32 = 0.0;
            let mut duration: f32 = 10.0;
            let mut slog3 = false;
            let mut use_gpu = false;

            let mut i = 0;
            while i < rest.len() {
                let a = &rest[i];
                if a == "--width" {
                    let val = next_arg(rest, &mut i, "--width")?;
                    width = val
                        .parse::<u32>()
                        .map_err(|_| format!("invalid --width '{val}'"))?;
                } else if let Some(val) = a.strip_prefix("--width=") {
                    width = val
                        .parse::<u32>()
                        .map_err(|_| format!("invalid --width '{val}'"))?;
                } else if a == "--height" {
                    let val = next_arg(rest, &mut i, "--height")?;
                    height = val
                        .parse::<u32>()
                        .map_err(|_| format!("invalid --height '{val}'"))?;
                } else if let Some(val) = a.strip_prefix("--height=") {
                    height = val
                        .parse::<u32>()
                        .map_err(|_| format!("invalid --height '{val}'"))?;
                } else if a == "--t" {
                    let val = next_arg(rest, &mut i, "--t")?;
                    t = val
                        .parse::<f32>()
                        .map_err(|_| format!("invalid --t '{val}'"))?;
                } else if let Some(val) = a.strip_prefix("--t=") {
                    t = val
                        .parse::<f32>()
                        .map_err(|_| format!("invalid --t '{val}'"))?;
                } else if a == "--duration" {
                    let val = next_arg(rest, &mut i, "--duration")?;
                    duration = val
                        .parse::<f32>()
                        .map_err(|_| format!("invalid --duration '{val}'"))?;
                } else if let Some(val) = a.strip_prefix("--duration=") {
                    duration = val
                        .parse::<f32>()
                        .map_err(|_| format!("invalid --duration '{val}'"))?;
                } else if a == "--slog3" {
                    slog3 = true;
                } else if a == "--gpu" {
                    use_gpu = true;
                } else if a.starts_with('-') {
                    return Err(format!("unknown option '{a}'"));
                } else {
                    positional.push(a.clone());
                }
                i += 1;
            }

            let out = positional
                .first()
                .ok_or_else(|| "missing <out.ppm|out.rgba> for 'shader-test'".to_string())?;
            if positional.len() > 1 {
                return Err(format!("unexpected extra argument '{}'", positional[1]));
            }
            if width == 0 || height == 0 {
                return Err("width and height must be greater than 0".to_string());
            }

            Ok(Command::ShaderTest {
                out: PathBuf::from(out),
                width,
                height,
                t,
                duration,
                slog3,
                use_gpu,
            })
        }
        other => Err(format!("unknown command '{other}'")),
    }
}

fn run(cmd: Command) -> Result<(), String> {
    match cmd {
        Command::Help => {
            println!("{}", usage());
            Ok(())
        }
        Command::Version => {
            println!("cutfile-rs {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        Command::Resolve { file, options } => {
            let rxd = Cutfile::open_read_only(&file)
                .map_err(|e| format!("failed to open '{}': {e}", file.display()))?;
            let plan = resolve_film(&rxd, &options)
                .map_err(|e| format!("failed to resolve '{}': {e}", file.display()))?;
            let json = serde_json::to_string_pretty(&plan)
                .map_err(|e| format!("failed to serialize ResolvedPlan: {e}"))?;
            println!("{json}");
            Ok(())
        }
        Command::Audio { file, out, options } => {
            let rxd = Cutfile::open_read_only(&file)
                .map_err(|e| format!("failed to open '{}': {e}", file.display()))?;
            let plan = resolve_film(&rxd, &options)
                .map_err(|e| format!("failed to resolve '{}': {e}", file.display()))?;
            let compile_opts = AudioCompileOptions {
                base_dir: None,
                output_path: Some(out.clone()),
            };
            let res = compile_audio_in_ram(&rxd, &plan, &compile_opts)
                .map_err(|e| format!("audio compile failed: {e}"))?;
            println!(
                "[Cutfile Audio] {} | {:.3}s ({} frames) | {}Hz {}ch | RAM compile: {:.2}ms",
                out.display(),
                res.duration_seconds,
                res.total_frames,
                res.sample_rate,
                res.channels,
                res.ram_compile_ms
            );
            Ok(())
        }
        Command::Info { file, options } => {
            let rxd = Cutfile::open_read_only(&file)
                .map_err(|e| format!("failed to open '{}': {e}", file.display()))?;
            let plan = resolve_film(&rxd, &options)
                .map_err(|e| format!("failed to resolve '{}': {e}", file.display()))?;

            println!("Cutfile Film: {} ({})", plan.film_id, plan.schema_version);
            println!("  File:       {}", file.display());
            println!(
                "  Video:      {}x{} @ {}/{} fps ({})",
                plan.output.width,
                plan.output.height,
                plan.output.fps.num,
                plan.output.fps.den,
                plan.output.color_space
            );
            println!(
                "  Audio:      {}Hz {}ch (target {:.1} LUFS)",
                plan.output.sample_rate, plan.output.channels, plan.output.target_lufs
            );
            println!(
                "  Duration:   {:.3}s ({}/{})",
                plan.duration_seconds, plan.duration.num, plan.duration.den
            );
            println!("  Spans:      {}", plan.spans.len());
            for s in &plan.spans {
                println!(
                    "    - {} [take={}] {:.3}s..{:.3}s ({} nodes)",
                    s.span_id,
                    s.take_id,
                    s.start.to_seconds(),
                    s.end.to_seconds(),
                    s.nodes.len()
                );
            }
            println!("  Overlays:   {}", plan.overlays.len());
            for ov in &plan.overlays {
                println!(
                    "    - {} [layer={}, anchor={:?}] {:.3}s..{:.3}s ({:?})",
                    ov.overlay_id,
                    ov.layer,
                    ov.anchor_source,
                    ov.start.to_seconds(),
                    ov.end.to_seconds(),
                    ov.node.kind
                );
            }
            if !plan.branch_choices.is_empty() {
                println!("  Branches:   {}", plan.branch_choices.len());
                for b in &plan.branch_choices {
                    println!(
                        "    - {} -> {} (seq={}, available=[{}])",
                        b.branch_point_id,
                        b.branch_id,
                        b.sequence_id,
                        b.available_branches.join(", ")
                    );
                }
            }
            if !plan.node_choices.is_empty() {
                println!("  Choices:    {}", plan.node_choices.len());
                for c in &plan.node_choices {
                    let takes: Vec<&str> = c.available_takes.iter().map(|t| t.id.as_str()).collect();
                    println!(
                        "    - {} -> {} (available=[{}])",
                        c.choice_node_id,
                        c.active_take_id,
                        takes.join(", ")
                    );
                }
            }
            if !plan.warnings.is_empty() {
                println!("  Warnings:   {}", plan.warnings.len());
                for w in &plan.warnings {
                    println!("    ! {w}");
                }
            }
            Ok(())
        }
        Command::Log { file, limit, json } => {
            let rxd = Cutfile::open_read_only(&file)
                .map_err(|e| format!("failed to open '{}': {e}", file.display()))?;
            let revisions = rxd
                .list_revisions(limit)
                .map_err(|e| format!("failed to list revisions in '{}': {e}", file.display()))?;
            if json {
                let out = serde_json::to_string_pretty(&revisions)
                    .map_err(|e| format!("failed to serialize revisions: {e}"))?;
                println!("{out}");
            } else if revisions.is_empty() {
                println!("No revisions.");
            } else {
                for rev in &revisions {
                    let author_str = if rev.author.is_empty() {
                        String::new()
                    } else {
                        format!(" ({})", rev.author)
                    };
                    println!("{}  {}{}  {}", rev.id, rev.created_at, author_str, rev.message);
                }
            }
            Ok(())
        }
        Command::Commit {
            file,
            message,
            author,
            json,
        } => {
            let rxd = Cutfile::open_read_write(&file)
                .map_err(|e| format!("failed to open '{}': {e}", file.display()))?;
            let rev = rxd
                .commit_revision(&message, &author)
                .map_err(|e| format!("failed to commit revision: {e}"))?;
            if json {
                let out = serde_json::to_string_pretty(&rev)
                    .map_err(|e| format!("failed to serialize revision: {e}"))?;
                println!("{out}");
            } else {
                println!(
                    "[Cutfile Commit] {} | {} | {}",
                    rev.id, rev.created_at, rev.message
                );
            }
            Ok(())
        }
        Command::Checkout { file, rev_id, json } => {
            let rxd = Cutfile::open_read_write(&file)
                .map_err(|e| format!("failed to open '{}': {e}", file.display()))?;
            let rev = rxd
                .checkout_revision(&rev_id)
                .map_err(|e| format!("failed to checkout '{}': {e}", rev_id))?;
            if json {
                let out = serde_json::to_string_pretty(&rev)
                    .map_err(|e| format!("failed to serialize revision: {e}"))?;
                println!("{out}");
            } else {
                println!(
                    "[Cutfile Checkout] {} | {} | {}",
                    rev.id, rev.created_at, rev.message
                );
            }
            Ok(())
        }
        Command::Undo { file, json } => {
            let rxd = Cutfile::open_read_write(&file)
                .map_err(|e| format!("failed to open '{}': {e}", file.display()))?;
            let Some(rev) = rxd
                .undo_revision()
                .map_err(|e| format!("failed to undo '{}': {e}", file.display()))?
            else {
                return Err(format!("nothing to undo in '{}'", file.display()));
            };
            if json {
                let out = serde_json::to_string_pretty(&rev)
                    .map_err(|e| format!("failed to serialize revision: {e}"))?;
                println!("{out}");
            } else {
                println!(
                    "[Cutfile Undo] {} | {} | {}",
                    rev.id, rev.created_at, rev.message
                );
            }
            Ok(())
        }
        Command::ShaderTest {
            out,
            width,
            height,
            t,
            duration,
            slog3,
            use_gpu,
        } => {
            let uniforms = CutfileFrameUniforms::new(width, height, t, duration);
            let start = Instant::now();

            let (mut frame, backend_label) = if use_gpu {
                #[cfg(feature = "gpu")]
                {
                    let ctx = cutfile_gpu::wgpu_backend::GpuContext::new()
                        .map_err(|e| format!("GPU init failed: {e}"))?;
                    let label = format!("wgpu ({})", ctx.adapter_info().name);
                    let f = ctx
                        .render_procedural_card(uniforms)
                        .map_err(|e| format!("GPU shader render failed: {e}"))?;
                    let f = if slog3 {
                        ctx.slog3_to_rec709(&f, None)
                            .map_err(|e| format!("GPU color convert failed: {e}"))?
                    } else {
                        f
                    };
                    (f, label)
                }
                #[cfg(not(feature = "gpu"))]
                {
                    return Err(
                        "--gpu requested, but cutfile-rs was built without the 'gpu' feature (rebuild with --features gpu)"
                            .to_string(),
                    );
                }
            } else {
                let mut f = render_procedural_card(uniforms);
                if slog3 {
                    f = slog3_to_rec709(&f, None);
                }
                (f, "cpu-ref".to_string())
            };

            let render_ms = start.elapsed().as_secs_f64() * 1000.0;
            // Ensure frame is non-empty and matches requested dimensions.
            debug_assert_eq!(frame.width, width);
            debug_assert_eq!(frame.height, height);
            let checksum = frame.checksum_fnv1a();

            let ext = out
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_ascii_lowercase)
                .unwrap_or_default();

            let bytes_written = match ext.as_str() {
                "ppm" => {
                    let bytes = frame.to_ppm_bytes();
                    std::fs::write(&out, &bytes)
                        .map_err(|e| format!("failed to write '{}': {e}", out.display()))?;
                    bytes.len()
                }
                "rgba" => {
                    frame
                        .write_rgba(&out)
                        .map_err(|e| format!("failed to write '{}': {e}", out.display()))?;
                    frame.pixels.len()
                }
                other => {
                    return Err(format!(
                        "unsupported shader-test output extension '.{other}' (expected .ppm or .rgba)"
                    ));
                }
            };

            // Avoid unused_mut warning when gpu feature is enabled.
            let _ = &mut frame;

            println!(
                "[Cutfile Shader] {} | {}x{} @ t={:.3}s/{:.3}s | backend={} | render={:.2}ms | {} bytes | fnv1a={:016x}",
                out.display(),
                width,
                height,
                t,
                duration,
                backend_label,
                render_ms,
                bytes_written,
                checksum
            );
            Ok(())
        }
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    match parse_args(&args).and_then(run) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("error: {err}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|x| (*x).to_string()).collect()
    }

    #[test]
    fn parses_resolve_with_take_and_branch_overrides() {
        let cmd = parse_args(&s(&[
            "resolve",
            "film.cut",
            "--take",
            "b01_hook=t2",
            "--branch=seam_act2_fork=branch_b",
            "--node",
            "choice_gfx=t3",
        ]))
        .unwrap();

        match cmd {
            Command::Resolve { file, options } => {
                assert_eq!(file, PathBuf::from("film.cut"));
                assert_eq!(options.take_overrides.get("b01_hook").map(String::as_str), Some("t2"));
                assert_eq!(
                    options
                        .branch_overrides
                        .get("seam_act2_fork")
                        .map(String::as_str),
                    Some("branch_b")
                );
                assert_eq!(
                    options.node_overrides.get("choice_gfx").map(String::as_str),
                    Some("t3")
                );
            }
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn parses_audio_and_info_commands() {
        let audio = parse_args(&s(&[
            "audio",
            "film.cut",
            "out.wav",
            "--take",
            "s1=t3",
            "--node=choice_music=alt_mix",
        ]))
        .unwrap();
        assert!(matches!(
            audio,
            Command::Audio { ref file, ref out, ref options }
            if file == &PathBuf::from("film.cut")
                && out == &PathBuf::from("out.wav")
                && options.take_overrides.get("s1").map(String::as_str) == Some("t3")
                && options.node_overrides.get("choice_music").map(String::as_str) == Some("alt_mix")
        ));

        let info = parse_args(&s(&["info", "film.cut", "--node", "choice_gfx=t2"])).unwrap();
        assert!(matches!(
            info,
            Command::Info { ref file, ref options }
            if file == &PathBuf::from("film.cut")
                && options.node_overrides.get("choice_gfx").map(String::as_str) == Some("t2")
        ));
    }

    #[test]
    fn parses_shader_test_defaults_and_overrides() {
        let def = parse_args(&s(&["shader-test", "frame.ppm"])).unwrap();
        assert_eq!(
            def,
            Command::ShaderTest {
                out: PathBuf::from("frame.ppm"),
                width: 640,
                height: 360,
                t: 0.0,
                duration: 10.0,
                slog3: false,
                use_gpu: false,
            }
        );

        let custom = parse_args(&s(&[
            "shader-test",
            "out.rgba",
            "--width",
            "320",
            "--height=180",
            "--t",
            "1.25",
            "--duration=5.0",
            "--slog3",
        ]))
        .unwrap();
        assert_eq!(
            custom,
            Command::ShaderTest {
                out: PathBuf::from("out.rgba"),
                width: 320,
                height: 180,
                t: 1.25,
                duration: 5.0,
                slog3: true,
                use_gpu: false,
            }
        );
    }

    #[test]
    fn parses_revision_commands() {
        let log_cmd = parse_args(&s(&["log", "film.cut", "--limit", "5", "--json"])).unwrap();
        assert_eq!(
            log_cmd,
            Command::Log {
                file: PathBuf::from("film.cut"),
                limit: 5,
                json: true,
            }
        );

        let commit_cmd = parse_args(&s(&[
            "commit",
            "film.cut",
            "-m",
            "tighten intro",
            "--author",
            "vin",
        ]))
        .unwrap();
        assert_eq!(
            commit_cmd,
            Command::Commit {
                file: PathBuf::from("film.cut"),
                message: "tighten intro".to_string(),
                author: "vin".to_string(),
                json: false,
            }
        );

        let checkout_cmd = parse_args(&s(&["checkout", "film.cut", "rev_abc123"])).unwrap();
        assert_eq!(
            checkout_cmd,
            Command::Checkout {
                file: PathBuf::from("film.cut"),
                rev_id: "rev_abc123".to_string(),
                json: false,
            }
        );

        let undo_cmd = parse_args(&s(&["undo", "film.cut", "--json"])).unwrap();
        assert_eq!(
            undo_cmd,
            Command::Undo {
                file: PathBuf::from("film.cut"),
                json: true,
            }
        );
    }

    #[test]
    fn rejects_invalid_args() {
        assert!(parse_args(&s(&["resolve"])).is_err());
        assert!(parse_args(&s(&["audio", "film.cut"])).is_err());
        assert!(parse_args(&s(&["resolve", "film.cut", "--take", "badformat"])).is_err());
        assert!(parse_args(&s(&["shader-test", "out.ppm", "--width", "0"])).is_err());
        assert!(parse_args(&s(&["commit", "film.cut"])).is_err());
        assert!(parse_args(&s(&["checkout", "film.cut"])).is_err());
        assert!(parse_args(&s(&["unknown"])).is_err());
    }
}
