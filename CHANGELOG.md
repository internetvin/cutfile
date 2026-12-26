# Changelog

## 0.2.0

The file format is unchanged: `cutfile/v1` films open in both versions.

### Fixed
- **The npm package works.** In 0.1.0, nearly every command and the library failed after installing from npm.
- WAV files with extensible or long headers no longer decode as silence. Unsupported encodings are now an error.
- A mistyped `--set` switch or option is now an error instead of being ignored.

### Added
- `cutfile comment`: feedback saved with a snapshot of the film as the reviewer saw it. It survives edits, undo, and cleanup. Also available through MCP.
- WebGPU graphics render where the machine supports them.
- Renders name the scene and time when a graphic fails, and warn about anything left out.

### Removed
- `cutfile play` and the built-in web player. Any tool can play a `.cut` file, and you can build your own on the library.

## 0.1.0

First release.
