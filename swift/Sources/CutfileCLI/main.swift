import Foundation
import Cutfile

@main
struct CutfileCLI {
    static func printUsage() {
        fputs("""
        Usage:
          cutfile-cli resolve <file.cut> [--take span=take] [--branch bp=branch] [--node choice=take]
          cutfile-cli log <file.cut> [--limit N] [--json]
        """, stderr)
        fputs("\n", stderr)
    }

    static func main() {
        let args = Array(CommandLine.arguments.dropFirst())
        guard let cmd = args.first, args.count >= 2 else {
            printUsage()
            exit(1)
        }

        switch cmd {
        case "resolve":
            runResolve(args: Array(args.dropFirst()))
        case "log":
            runLog(args: Array(args.dropFirst()))
        default:
            printUsage()
            exit(1)
        }
    }

    static func runResolve(args: [String]) {
        var filePath = ""
        var takeOverrides: [String: String] = [:]
        var branchOverrides: [String: String] = [:]
        var nodeOverrides: [String: String] = [:]
        var i = 0
        while i < args.count {
            let a = args[i]
            if a == "--take", i + 1 < args.count {
                let parts = args[i + 1].split(separator: "=", maxSplits: 1)
                if parts.count == 2 { takeOverrides[String(parts[0])] = String(parts[1]) }
                i += 2
            } else if a == "--branch", i + 1 < args.count {
                let parts = args[i + 1].split(separator: "=", maxSplits: 1)
                if parts.count == 2 { branchOverrides[String(parts[0])] = String(parts[1]) }
                i += 2
            } else if a == "--node", i + 1 < args.count {
                let parts = args[i + 1].split(separator: "=", maxSplits: 1)
                if parts.count == 2 { nodeOverrides[String(parts[0])] = String(parts[1]) }
                i += 2
            } else {
                filePath = a
                i += 1
            }
        }

        guard !filePath.isEmpty else {
            printUsage()
            exit(1)
        }

        do {
            let file = try Cutfile(path: filePath)
            let plan = try file.resolve(options: ResolveOptions(
                takeOverrides: takeOverrides,
                branchOverrides: branchOverrides,
                nodeOverrides: nodeOverrides
            ))
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
            let data = try encoder.encode(plan)
            FileHandle.standardOutput.write(data)
            FileHandle.standardOutput.write(Data("\n".utf8))
        } catch {
            fputs("Error: \(error.localizedDescription)\n", stderr)
            exit(1)
        }
    }

    static func runLog(args: [String]) {
        var filePath = ""
        var asJSON = false
        var limit = 50
        var i = 0
        while i < args.count {
            let a = args[i]
            if a == "--json" {
                asJSON = true
                i += 1
            } else if a == "--limit", i + 1 < args.count {
                if let parsed = Int(args[i + 1]) {
                    limit = parsed
                }
                i += 2
            } else {
                filePath = a
                i += 1
            }
        }

        guard !filePath.isEmpty else {
            printUsage()
            exit(1)
        }

        do {
            let file = try Cutfile(path: filePath)
            let revisions = try file.listRevisions(limit: limit)
            if asJSON {
                let encoder = JSONEncoder()
                encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
                let data = try encoder.encode(revisions)
                FileHandle.standardOutput.write(data)
                FileHandle.standardOutput.write(Data("\n".utf8))
            } else if revisions.isEmpty {
                print("No revisions recorded.")
            } else {
                for rev in revisions {
                    let author = rev.author.flatMap { $0.isEmpty ? nil : $0 } ?? "unknown"
                    let parentInfo = rev.parent_id.map { " (parent: \($0))" } ?? ""
                    print("\(rev.id)  \(rev.created_at)  [\(author)]  \(rev.message)\(parentInfo)")
                }
            }
        } catch {
            fputs("Error: \(error.localizedDescription)\n", stderr)
            exit(1)
        }
    }
}
