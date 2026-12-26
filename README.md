# Cutfile

[![CI](https://github.com/internetvin/cutfile/actions/workflows/ci.yml/badge.svg)](https://github.com/internetvin/cutfile/actions/workflows/ci.yml)

**An open file format that gives an agent the full context of a film.**

An agent can only help with a film as well as it understands it. A finished video shows the result, but not the versions you tried, the notes you left, or what you were going for.

A `.cut` file keeps all of that together: the edit, every alternate version, the transcript, live graphics, your notes, and the history. Hand it to an agent, or to another person, and they can pick up where you left off.

People bring taste and direction. Agents explore. Nothing gets overwritten.

## What an agent sees

`cutfile tree` describes a film in plain text. This one has a single clip, a director's note, and a shorter ending to compare (output shortened):

```text
Duration: 12.000s
Argument: "Good tools disappear when you use them."

SEQUENCE seq_main
└─ ◇ SWITCH clip_01_switch (active: v1 | options: [v1*, tight])
   ├─ [ACTIVE] v1     12.000s  [FIRE: "Keep the laugh"]
   └─ [ALT]    tight  10.000s
```

The agent can see what the film is trying to say, what you liked, and which options are still open.

## Try it

You need [Node.js](https://nodejs.org) 22.13 or later and [FFmpeg](https://ffmpeg.org).

```bash
npm install -g @cutfile/cli

# Start a film from any video
cutfile init myfilm.cut your_video.mp4

# Try an ending 2 seconds shorter, and keep the original
echo '{"ops":[{"op":"trim_node","nodeId":"clip_01","trimEnd":2,"asNewOptionKey":"tight"}]}' > patch.json
cutfile edit myfilm.cut patch.json --commit "Try a tighter ending"

# See both versions, then compare them
cutfile tree myfilm.cut
cutfile diff myfilm.cut --set clip_01_switch=tight

# Leave a comment, pinned to the version you were watching
cutfile comment myfilm.cut "Hold this a beat longer" --at 4.5
cutfile log myfilm.cut

# Render the shorter one
cutfile render myfilm.cut tight.mp4 --set clip_01_switch=tight
```

Films with live graphics also need Chrome, Chromium, or Edge to use the included renderer.

## Use it with your agent

Run `cutfile setup` to add the Cutfile skill to the coding agents on your computer. Then ask for what you want: "Try three different openings" or "Cut this down, but keep the laugh."

For any agent that supports MCP:

```json
{
  "mcpServers": {
    "cutfile": { "command": "npx", "args": ["-y", "@cutfile/cli", "mcp"] }
  }
}
```

You can also give an agent [AGENTS.md](./AGENTS.md) directly.

## How it works

A `.cut` file is a SQLite database, so almost any language or tool can open it. A film is built from three parts:

- **Sequence:** things that play one after another.
- **Stack:** things that play at the same time.
- **Switch:** a choice between options. An option can be a trim, a color grade, a title, or an entire ending.

Graphics and B-roll can attach to a clip or a spoken word, so they move with the edit. Each comment keeps a snapshot of the film it was about, so it still makes sense after the cut changes. Large footage stays where it is, and the file links to it.

**The format fixes time, structure, and history. It leaves the creative choices open.** Graphics can use any technology, and any tool can render the film. The renderer in this repo is one example. You can also export to DaVinci Resolve, Premiere Pro, or Final Cut Pro.

## Status

Cutfile is an open draft. The schema may change, and any breaking change will use a new version number.

Use it, build on it, and change it. [Issues](https://github.com/internetvin/cutfile/issues) and pull requests are welcome from people and agents.

## Learn more

- [SPEC.md](./SPEC.md): the format, for people building tools
- [DOCS.md](./DOCS.md): the full guide, including every command and the TypeScript, Python, Rust, and Swift libraries
- [AGENTS.md](./AGENTS.md): instructions for agents
- [schema.sql](./schema.sql): the database schema

MIT licensed. See [LICENSE](./LICENSE).
