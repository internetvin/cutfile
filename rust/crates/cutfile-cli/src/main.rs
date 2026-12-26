//! `cutfile-rs` — Native cross-platform CLI for Cutfile (`.cut`) computational films
//! (`Sequence + Stack + Switch`).
//!
//! Subcommands:
//!   cutfile-rs resolve     <file.cut> [--set switch=option ...]
//!   cutfile-rs tree        <file.cut> [--set switch=option ...]
//!   cutfile-rs diff        <file.cut> --set switch=option ... [--json]
//!   cutfile-rs audio       <file.cut> <out.wav|out.m4a> [--set switch=option ...]
//!   cutfile-rs info        <file.cut> [--set switch=option ...]
//!   cutfile-rs log         <file.cut> [--limit N] [--json]
//!   cutfile-rs commit      <file.cut> -m <message> [--author <author>] [--json]
//!   cutfile-rs checkout    <file.cut> <rev_id> [--json]
//!   cutfile-rs undo        <file.cut> [--json]
//!   cutfile-rs dump        <file.cut> [out.json]
//!   cutfile-rs load        <in.json> <out.cut>
//!   cutfile-rs shader-test <out.ppm|out.rgba> [--width W] [--height H] [--t SECONDS] [--duration SECONDS] [--slog3] [--gpu]

use std::collections::BTreeMap;
use std::env;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Instant;

use cutfile_audio::{compile_audio_in_ram, AudioCompileOptions};
use cutfile_core::{resolve_film, Cutfile, ResolveOverrides, ResolvedPlan};
use cutfile_gpu::{render_procedural_card, slog3_to_rec709, CutfileFrameUniforms};
use serde_json::json;

#[derive(Debug, PartialEq)]
enum Command {
    Help,
    Version,
    Resolve {
        file: PathBuf,
        overrides: ResolveOverrides,
    },
    Tree {
        file: PathBuf,
        overrides: ResolveOverrides,
    },
    Diff {
        file: PathBuf,
        overrides: ResolveOverrides,
        json: bool,
    },
    Audio {
        file: PathBuf,
        out: PathBuf,
        overrides: ResolveOverrides,
    },
    Info {
        file: PathBuf,
        overrides: ResolveOverrides,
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
    Dump {
        file: PathBuf,
        out: Option<PathBuf>,
    },
    Load {
        input: PathBuf,
        out: PathBuf,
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
  cutfile-rs resolve <file.cut> [--set switch=option ...]
  cutfile-rs tree <file.cut> [--set switch=option ...]
  cutfile-rs diff <file.cut> --set switch=option ... [--json]
  cutfile-rs audio <file.cut> <out.wav|out.m4a> [--set switch=option ...]
  cutfile-rs info <file.cut> [--set switch=option ...]
  cutfile-rs log <file.cut> [--limit N] [--json]
  cutfile-rs commit <file.cut> -m <message> [--author <author>] [--json]
  cutfile-rs checkout <file.cut> <rev_id> [--json]
  cutfile-rs undo <file.cut> [--json]
  cutfile-rs dump <file.cut> [out.json]
  cutfile-rs load <in.json> <out.cut>
  cutfile-rs shader-test <out.ppm|out.rgba> [--width W] [--height H] [--t SECONDS] [--duration SECONDS] [--slog3] [--gpu]

OPTIONS:
  --set <switch=option>   Override active option for a switch in memory (repeatable)
  --use <switch=option>   Convenience alias for --set (repeatable)
  -m, --message <MSG>     Revision commit message (for 'commit')
  --author <NAME>         Revision author name (for 'commit')
  -n, --limit <N>         Maximum number of revisions to show (for 'log', default: 20)
  --json                  Output machine-readable JSON (for 'diff', 'log', 'commit', 'checkout', 'undo')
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
        return Err(format!(
            "invalid {flag} value '{raw}': expected switch=option"
        ));
    };
    if k.is_empty() || v.is_empty() {
        return Err(format!(
            "invalid {flag} value '{raw}': switch and option must be non-empty"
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

fn parse_resolve_args(
    args: &[String],
    allow_json: bool,
) -> Result<(Vec<String>, ResolveOverrides, bool), String> {
    let mut positional = Vec::new();
    let mut overrides = ResolveOverrides::new();
    let mut json = false;
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == "--set" {
            let val = next_arg(args, &mut i, "--set")?;
            let (k, v) = parse_kv(&val, "--set")?;
            overrides.switches.insert(k, v);
        } else if let Some(val) = a.strip_prefix("--set=") {
            let (k, v) = parse_kv(val, "--set")?;
            overrides.switches.insert(k, v);
        } else if a == "--use" {
            let val = next_arg(args, &mut i, "--use")?;
            let (k, v) = parse_kv(&val, "--use")?;
            overrides.switches.insert(k, v);
        } else if let Some(val) = a.strip_prefix("--use=") {
            let (k, v) = parse_kv(val, "--use")?;
            overrides.switches.insert(k, v);
        } else if allow_json && a == "--json" {
            json = true;
        } else if a.starts_with('-') {
            return Err(format!("unknown option '{a}'"));
        } else {
            positional.push(a.clone());
        }
        i += 1;
    }
    Ok((positional, overrides, json))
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
            let (pos, overrides, _) = parse_resolve_args(rest, false)?;
            let file = pos
                .first()
                .ok_or_else(|| "missing <file.cut> for 'resolve'".to_string())?;
            if pos.len() > 1 {
                return Err(format!("unexpected extra argument '{}'", pos[1]));
            }
            Ok(Command::Resolve {
                file: PathBuf::from(file),
                overrides,
            })
        }
        "tree" => {
            let (pos, overrides, _) = parse_resolve_args(rest, false)?;
            let file = pos
                .first()
                .ok_or_else(|| "missing <file.cut> for 'tree'".to_string())?;
            if pos.len() > 1 {
                return Err(format!("unexpected extra argument '{}'", pos[1]));
            }
            Ok(Command::Tree {
                file: PathBuf::from(file),
                overrides,
            })
        }
        "diff" => {
            let (pos, overrides, json) = parse_resolve_args(rest, true)?;
            let file = pos
                .first()
                .ok_or_else(|| "missing <file.cut> for 'diff'".to_string())?;
            if pos.len() > 1 {
                return Err(format!("unexpected extra argument '{}'", pos[1]));
            }
            Ok(Command::Diff {
                file: PathBuf::from(file),
                overrides,
                json,
            })
        }
        "audio" => {
            let (pos, overrides, _) = parse_resolve_args(rest, false)?;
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
                overrides,
            })
        }
        "info" => {
            let (pos, overrides, _) = parse_resolve_args(rest, false)?;
            let file = pos
                .first()
                .ok_or_else(|| "missing <file.cut> for 'info'".to_string())?;
            if pos.len() > 1 {
                return Err(format!("unexpected extra argument '{}'", pos[1]));
            }
            Ok(Command::Info {
                file: PathBuf::from(file),
                overrides,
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
        "dump" => {
            let mut positional = Vec::new();
            for a in rest {
                if a.starts_with('-') {
                    return Err(format!("unknown option '{a}'"));
                }
                positional.push(a.clone());
            }
            let file = positional
                .first()
                .ok_or_else(|| "missing <file.cut> for 'dump'".to_string())?;
            if positional.len() > 2 {
                return Err(format!("unexpected extra argument '{}'", positional[2]));
            }
            Ok(Command::Dump {
                file: PathBuf::from(file),
                out: positional.get(1).map(PathBuf::from),
            })
        }
        "load" => {
            let mut positional = Vec::new();
            for a in rest {
                if a.starts_with('-') {
                    return Err(format!("unknown option '{a}'"));
                }
                positional.push(a.clone());
            }
            let input = positional
                .first()
                .ok_or_else(|| "missing <in.json> for 'load'".to_string())?;
            let out = positional
                .get(1)
                .ok_or_else(|| "missing <out.cut> for 'load'".to_string())?;
            if positional.len() > 2 {
                return Err(format!("unexpected extra argument '{}'", positional[2]));
            }
            Ok(Command::Load {
                input: PathBuf::from(input),
                out: PathBuf::from(out),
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

fn format_node_kinds(nodes: &[cutfile_core::ResolvedNode]) -> String {
    if nodes.is_empty() {
        return "empty".to_string();
    }
    nodes
        .iter()
        .map(|n| {
            if let Some(op) = n.op_name.as_deref() {
                format!("{}:{op}", n.kind)
            } else {
                n.kind.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("+")
}

fn print_plan_summary(file_display: &str, cutfile: &Cutfile, plan: &ResolvedPlan) -> Result<(), String> {
    let film = cutfile
        .get_film()
        .map_err(|e| format!("failed to read film config: {e}"))?;

    println!("Cutfile Film: {} ({})", plan.film_id, plan.schema_version);
    println!("  File:       {file_display}");
    println!("  Root:       {}", film.root_node_id);
    println!(
        "  Video:      {}x{} @ {}/{} fps ({})",
        plan.width, plan.height, plan.fps.num, plan.fps.den, film.color_space
    );
    println!(
        "  Audio:      {}Hz {}ch (target {:.1} LUFS)",
        plan.sample_rate, plan.channels, plan.target_lufs
    );
    println!(
        "  Duration:   {:.3}s ({}/{})",
        plan.duration_seconds, plan.duration.num, plan.duration.den
    );

    if !plan.switches.is_empty() {
        println!("  Switches:   {}", plan.switches.len());
        for sw in &plan.switches {
            let marker = if sw.active_option != sw.default_option {
                format!(" (default={})", sw.default_option)
            } else {
                String::new()
            };
            println!(
                "    - {} = {}{} [options: {}] ({:.3}s..{:.3}s)",
                sw.switch_id,
                sw.active_option,
                marker,
                sw.options.join(", "),
                sw.start_seconds,
                sw.end_seconds
            );
        }
    }

    println!("  Segments:   {}", plan.segments.len());
    for seg in &plan.segments {
        let sw_tag = match (&seg.switch_id, &seg.option_key) {
            (Some(sw), Some(opt)) => format!(" [{sw}={opt}]"),
            _ => String::new(),
        };
        println!(
            "    - {}{} {:.3}s..{:.3}s ({} nodes: {})",
            seg.segment_id,
            sw_tag,
            seg.start_seconds,
            seg.end_seconds,
            seg.nodes.len(),
            format_node_kinds(&seg.nodes)
        );
    }

    println!("  Overlays:   {}", plan.overlays.len());
    for ov in &plan.overlays {
        println!(
            "    - {} [layer={}, anchor={}] {:.3}s..{:.3}s ({})",
            ov.overlay_id,
            ov.layer,
            ov.anchor_resolved_by,
            ov.start_seconds,
            ov.end_seconds,
            format_node_kinds(&ov.nodes)
        );
    }

    if !plan.warnings.is_empty() {
        println!("  Warnings:   {}", plan.warnings.len());
        for w in &plan.warnings {
            println!("    ! {w}");
        }
    }
    Ok(())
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
        Command::Resolve { file, overrides } => {
            let cutfile = Cutfile::open_read_only(&file)
                .map_err(|e| format!("failed to open '{}': {e}", file.display()))?;
            let plan = resolve_film(&cutfile, &overrides)
                .map_err(|e| format!("failed to resolve '{}': {e}", file.display()))?;
            let json = serde_json::to_string_pretty(&plan)
                .map_err(|e| format!("failed to serialize ResolvedPlan: {e}"))?;
            println!("{json}");
            Ok(())
        }
        Command::Tree { file, overrides } | Command::Info { file, overrides } => {
            let cutfile = Cutfile::open_read_only(&file)
                .map_err(|e| format!("failed to open '{}': {e}", file.display()))?;
            let plan = resolve_film(&cutfile, &overrides)
                .map_err(|e| format!("failed to resolve '{}': {e}", file.display()))?;
            print_plan_summary(&file.display().to_string(), &cutfile, &plan)
        }
        Command::Diff {
            file,
            overrides,
            json,
        } => {
            let cutfile = Cutfile::open_read_only(&file)
                .map_err(|e| format!("failed to open '{}': {e}", file.display()))?;
            let base = resolve_film(&cutfile, &ResolveOverrides::default())
                .map_err(|e| format!("failed to resolve baseline '{}': {e}", file.display()))?;
            let alt = resolve_film(&cutfile, &overrides)
                .map_err(|e| format!("failed to resolve overridden '{}': {e}", file.display()))?;

            let delta = alt.duration - base.duration;
            let base_sw: BTreeMap<&str, &str> = base
                .switches
                .iter()
                .map(|s| (s.switch_id.as_str(), s.active_option.as_str()))
                .collect();
            let alt_sw: BTreeMap<&str, &str> = alt
                .switches
                .iter()
                .map(|s| (s.switch_id.as_str(), s.active_option.as_str()))
                .collect();
            let mut switches_changed = Vec::new();
            for (k, v_alt) in &alt_sw {
                let v_base = base_sw.get(k).copied();
                if v_base != Some(*v_alt) {
                    switches_changed.push(((*k).to_string(), v_base.map(str::to_string), (*v_alt).to_string()));
                }
            }

            let base_segs: BTreeMap<&str, _> = base
                .segments
                .iter()
                .map(|s| (s.segment_id.as_str(), s))
                .collect();
            let alt_segs: BTreeMap<&str, _> = alt
                .segments
                .iter()
                .map(|s| (s.segment_id.as_str(), s))
                .collect();
            let segments_added: Vec<String> = alt
                .segments
                .iter()
                .filter(|s| !base_segs.contains_key(s.segment_id.as_str()))
                .map(|s| s.segment_id.clone())
                .collect();
            let segments_removed: Vec<String> = base
                .segments
                .iter()
                .filter(|s| !alt_segs.contains_key(s.segment_id.as_str()))
                .map(|s| s.segment_id.clone())
                .collect();

            let base_ovs: BTreeMap<&str, _> = base
                .overlays
                .iter()
                .map(|o| (o.overlay_id.as_str(), o))
                .collect();
            let alt_ovs: BTreeMap<&str, _> = alt
                .overlays
                .iter()
                .map(|o| (o.overlay_id.as_str(), o))
                .collect();
            let overlays_added: Vec<String> = alt
                .overlays
                .iter()
                .filter(|o| !base_ovs.contains_key(o.overlay_id.as_str()))
                .map(|o| o.overlay_id.clone())
                .collect();
            let overlays_removed: Vec<String> = base
                .overlays
                .iter()
                .filter(|o| !alt_ovs.contains_key(o.overlay_id.as_str()))
                .map(|o| o.overlay_id.clone())
                .collect();
            let mut overlays_shifted = Vec::new();
            for o in &alt.overlays {
                if let Some(bo) = base_ovs.get(o.overlay_id.as_str()) {
                    if bo.start != o.start || bo.end != o.end {
                        overlays_shifted.push((
                            o.overlay_id.clone(),
                            bo.start_seconds,
                            o.start_seconds,
                        ));
                    }
                }
            }

            if json {
                let payload = json!({
                    "film_id": alt.film_id,
                    "base_duration": base.duration,
                    "alt_duration": alt.duration,
                    "delta_duration": delta,
                    "delta_seconds": delta.to_seconds(),
                    "switches_changed": switches_changed.iter().map(|(id, from, to)| json!({
                        "switch_id": id,
                        "from": from,
                        "to": to,
                    })).collect::<Vec<_>>(),
                    "segments_added": segments_added,
                    "segments_removed": segments_removed,
                    "overlays_added": overlays_added,
                    "overlays_removed": overlays_removed,
                    "overlays_shifted": overlays_shifted.iter().map(|(id, from, to)| json!({
                        "overlay_id": id,
                        "from_start_seconds": from,
                        "to_start_seconds": to,
                    })).collect::<Vec<_>>(),
                });
                let out = serde_json::to_string_pretty(&payload)
                    .map_err(|e| format!("failed to serialize diff: {e}"))?;
                println!("{out}");
            } else {
                println!(
                    "Cutfile Diff: {} ({:.3}s -> {:.3}s, delta {:+.3}s)",
                    alt.film_id,
                    base.duration_seconds,
                    alt.duration_seconds,
                    delta.to_seconds()
                );
                if !switches_changed.is_empty() {
                    println!("  Switches changed:");
                    for (id, from, to) in &switches_changed {
                        println!(
                            "    ~ {id}: {} -> {to}",
                            from.as_deref().unwrap_or("<inactive>")
                        );
                    }
                }
                for seg in &segments_removed {
                    println!("    - segment {seg}");
                }
                for seg in &segments_added {
                    println!("    + segment {seg}");
                }
                for ov in &overlays_removed {
                    println!("    - overlay {ov}");
                }
                for ov in &overlays_added {
                    println!("    + overlay {ov}");
                }
                for (id, from, to) in &overlays_shifted {
                    println!("    ~ overlay {id}: start {from:.3}s -> {to:.3}s");
                }
            }
            Ok(())
        }
        Command::Audio {
            file,
            out,
            overrides,
        } => {
            let cutfile = Cutfile::open_read_only(&file)
                .map_err(|e| format!("failed to open '{}': {e}", file.display()))?;
            let plan = resolve_film(&cutfile, &overrides)
                .map_err(|e| format!("failed to resolve '{}': {e}", file.display()))?;
            let compile_opts = AudioCompileOptions {
                base_dir: None,
                output_path: Some(out.clone()),
            };
            let res = compile_audio_in_ram(&cutfile, &plan, &compile_opts)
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
        Command::Log { file, limit, json } => {
            let cutfile = Cutfile::open_read_only(&file)
                .map_err(|e| format!("failed to open '{}': {e}", file.display()))?;
            let revisions = cutfile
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
                    println!(
                        "{}  {}{}  {}",
                        rev.id, rev.created_at, author_str, rev.message
                    );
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
            let cutfile = Cutfile::open_read_write(&file)
                .map_err(|e| format!("failed to open '{}': {e}", file.display()))?;
            let rev = cutfile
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
            let cutfile = Cutfile::open_read_write(&file)
                .map_err(|e| format!("failed to open '{}': {e}", file.display()))?;
            let rev = cutfile
                .checkout_revision(&rev_id)
                .map_err(|e| format!("failed to checkout '{rev_id}': {e}"))?;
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
            let cutfile = Cutfile::open_read_write(&file)
                .map_err(|e| format!("failed to open '{}': {e}", file.display()))?;
            let Some(rev) = cutfile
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
        Command::Dump { file, out } => {
            let cutfile = Cutfile::open_read_only(&file)
                .map_err(|e| format!("failed to open '{}': {e}", file.display()))?;
            let dump = cutfile
                .dump_json()
                .map_err(|e| format!("failed to dump '{}': {e}", file.display()))?;
            let text = serde_json::to_string_pretty(&dump)
                .map_err(|e| format!("failed to serialize dump: {e}"))?;
            if let Some(out_path) = out {
                std::fs::write(&out_path, format!("{text}\n"))
                    .map_err(|e| format!("failed to write '{}': {e}", out_path.display()))?;
                println!("[Cutfile Dump] {} -> {}", file.display(), out_path.display());
            } else {
                println!("{text}");
            }
            Ok(())
        }
        Command::Load { input, out } => {
            let raw = std::fs::read_to_string(&input)
                .map_err(|e| format!("failed to read '{}': {e}", input.display()))?;
            let dump: serde_json::Value = serde_json::from_str(&raw)
                .map_err(|e| format!("invalid JSON in '{}': {e}", input.display()))?;
            let _ = Cutfile::load_json(&out, &dump)
                .map_err(|e| format!("failed to load '{}': {e}", out.display()))?;
            println!("[Cutfile Load] {} -> {}", input.display(), out.display());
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
    fn parses_resolve_with_set_and_use_overrides() {
        let cmd = parse_args(&s(&[
            "resolve",
            "film.cut",
            "--set",
            "opening=v2",
            "--set=ending=full",
            "--use",
            "grade=warm",
            "--use=title_style=bold",
        ]))
        .unwrap();

        match cmd {
            Command::Resolve { file, overrides } => {
                assert_eq!(file, PathBuf::from("film.cut"));
                assert_eq!(overrides.switches.get("opening").map(String::as_str), Some("v2"));
                assert_eq!(overrides.switches.get("ending").map(String::as_str), Some("full"));
                assert_eq!(overrides.switches.get("grade").map(String::as_str), Some("warm"));
                assert_eq!(
                    overrides.switches.get("title_style").map(String::as_str),
                    Some("bold")
                );
            }
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn parses_audio_info_tree_diff_dump_and_load_commands() {
        let audio = parse_args(&s(&[
            "audio",
            "film.cut",
            "out.wav",
            "--set",
            "intro=v2",
            "--use=music_mix=alt",
        ]))
        .unwrap();
        assert!(matches!(
            audio,
            Command::Audio { ref file, ref out, ref overrides }
            if file == &PathBuf::from("film.cut")
                && out == &PathBuf::from("out.wav")
                && overrides.switches.get("intro").map(String::as_str) == Some("v2")
                && overrides.switches.get("music_mix").map(String::as_str) == Some("alt")
        ));

        let info = parse_args(&s(&["info", "film.cut", "--set", "grade=cool"])).unwrap();
        assert!(matches!(
            info,
            Command::Info { ref file, ref overrides }
            if file == &PathBuf::from("film.cut")
                && overrides.switches.get("grade").map(String::as_str) == Some("cool")
        ));

        let tree = parse_args(&s(&["tree", "film.cut", "--use", "ending=alt"])).unwrap();
        assert!(matches!(
            tree,
            Command::Tree { ref file, ref overrides }
            if file == &PathBuf::from("film.cut")
                && overrides.switches.get("ending").map(String::as_str) == Some("alt")
        ));

        let diff = parse_args(&s(&[
            "diff",
            "film.cut",
            "--set",
            "ending=alt",
            "--json",
        ]))
        .unwrap();
        assert!(matches!(
            diff,
            Command::Diff { ref file, ref overrides, json: true }
            if file == &PathBuf::from("film.cut")
                && overrides.switches.get("ending").map(String::as_str) == Some("alt")
        ));

        let dump = parse_args(&s(&["dump", "film.cut", "backup.json"])).unwrap();
        assert_eq!(
            dump,
            Command::Dump {
                file: PathBuf::from("film.cut"),
                out: Some(PathBuf::from("backup.json")),
            }
        );

        let load = parse_args(&s(&["load", "backup.json", "restored.cut"])).unwrap();
        assert_eq!(
            load,
            Command::Load {
                input: PathBuf::from("backup.json"),
                out: PathBuf::from("restored.cut"),
            }
        );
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
    fn rejects_invalid_and_unsupported_args() {
        assert!(parse_args(&s(&["resolve"])).is_err());
        assert!(parse_args(&s(&["audio", "film.cut"])).is_err());
        assert!(parse_args(&s(&["resolve", "film.cut", "--set", "badformat"])).is_err());
        assert!(parse_args(&s(&["resolve", "film.cut", "--use", "=missingkey"])).is_err());
        // Unsupported override flags must be rejected cleanly
        assert!(parse_args(&s(&["resolve", "film.cut", "--take", "s1=t2"])).is_err());
        assert!(parse_args(&s(&["resolve", "film.cut", "--branch", "bp=b2"])).is_err());
        assert!(parse_args(&s(&["resolve", "film.cut", "--node", "ch=t2"])).is_err());
        assert!(parse_args(&s(&["shader-test", "out.ppm", "--width", "0"])).is_err());
        assert!(parse_args(&s(&["commit", "film.cut"])).is_err());
        assert!(parse_args(&s(&["checkout", "film.cut"])).is_err());
        assert!(parse_args(&s(&["dump"])).is_err());
        assert!(parse_args(&s(&["load", "in.json"])).is_err());
        assert!(parse_args(&s(&["unknown"])).is_err());
    }

    #[test]
    fn end_to_end_cli_commands_on_disk() {
        use cutfile_core::{FilmConfig, NodeKind, NodeSpec, RationalTime};

        let tmp_dir = std::env::temp_dir().join(format!("cutfile_cli_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp_dir);
        std::fs::create_dir_all(&tmp_dir).unwrap();

        let film_path = tmp_dir.join("sample.cut");
        let wav_path = tmp_dir.join("out.wav");
        let dump_path = tmp_dir.join("dump.json");
        let restored_path = tmp_dir.join("restored.cut");

        {
            let film = FilmConfig::new("cli_test_film", "root");
            let cf = Cutfile::create(&film_path, &film).unwrap();

            let mut sw = NodeSpec::new("intro", NodeKind::Switch);
            sw.active_option = Some("v1".into());
            let mut v1 = NodeSpec::new("intro_v1", NodeKind::Card);
            v1.option_key = Some("v1".into());
            v1.duration = Some(RationalTime::new(2, 1));
            let mut v2 = NodeSpec::new("intro_v2", NodeKind::Card);
            v2.option_key = Some("v2".into());
            v2.duration = Some(RationalTime::new(1, 1));
            sw.children = vec![v1, v2];
            cf.put_node_tree(Some("root"), None, 0, &sw).unwrap();
        }

        let fp = film_path.to_str().unwrap();
        let wp = wav_path.to_str().unwrap();
        let dp = dump_path.to_str().unwrap();
        let rp = restored_path.to_str().unwrap();

        run(parse_args(&s(&["resolve", fp, "--set", "intro=v2"])).unwrap()).unwrap();
        run(parse_args(&s(&["tree", fp, "--use=intro=v2"])).unwrap()).unwrap();
        run(parse_args(&s(&["info", fp])).unwrap()).unwrap();
        run(parse_args(&s(&["diff", fp, "--set", "intro=v2", "--json"])).unwrap()).unwrap();
        run(parse_args(&s(&["audio", fp, wp, "--set", "intro=v2"])).unwrap()).unwrap();
        assert!(wav_path.exists());

        run(parse_args(&s(&["commit", fp, "-m", "initial", "--json"])).unwrap()).unwrap();
        run(parse_args(&s(&["log", fp, "--json"])).unwrap()).unwrap();
        run(parse_args(&s(&["dump", fp, dp])).unwrap()).unwrap();
        run(parse_args(&s(&["load", dp, rp])).unwrap()).unwrap();

        let restored = Cutfile::open_read_only(&restored_path).unwrap();
        let plan = restored
            .resolve(&ResolveOverrides::new().set("intro", "v2"))
            .unwrap();
        assert_eq!(plan.duration, RationalTime::new(1, 1));
        assert_eq!(plan.segments.len(), 1);
        assert_eq!(plan.segments[0].segment_id, "intro_v2");

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
