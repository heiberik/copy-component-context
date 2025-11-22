import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import * as jsonc from "jsonc-parser"; // You will need to install this: npm install jsonc-parser

/**
 * CONFIGURATION
 */
const MAX_DEPTH = 5; // How deep the recursion goes
const EXCLUDED_EXTENSIONS = [
  ".png",
  ".jpg",
  ".jpeg",
  ".svg",
  ".gif",
  ".ico",
  ".pdf",
  ".css",
  ".scss",
  ".less",
  ".json",
];
const EXCLUDED_DIRS = ["node_modules", ".git", ".next", "dist", "build", "out"];

export function activate(context: vscode.ExtensionContext) {
  let disposable = vscode.commands.registerCommand(
    "copy-component-context.copy",
    async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showErrorMessage("No active file found.");
        return;
      }

      const rootFilePath = editor.document.fileName;
      const rootPath = vscode.workspace.workspaceFolders?.[0].uri.fsPath;

      if (!rootPath) {
        vscode.window.showErrorMessage("Please open a folder/workspace first.");
        return;
      }

      // Load tsconfig paths/aliases
      const aliasMap = loadTsConfigPaths(rootPath);

      const visited = new Set<string>();
      const filesData: { path: string; content: string }[] = [];

      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Gathering Recursive Context...",
            cancellable: false,
          },
          async () => {
            await traverse(
              rootFilePath,
              0,
              visited,
              filesData,
              rootPath,
              aliasMap
            );
          }
        );

        // Format Output for AI
        const output = generateAIOutput(filesData, rootPath);

        await vscode.env.clipboard.writeText(output);
        vscode.window.showInformationMessage(
          `Copied ${visited.size} files to clipboard!`
        );
      } catch (error: any) {
        vscode.window.showErrorMessage(
          `Error copying context: ${error.message}`
        );
      }
    }
  );

  context.subscriptions.push(disposable);
}

async function traverse(
  filePath: string,
  depth: number,
  visited: Set<string>,
  results: { path: string; content: string }[],
  rootPath: string,
  aliasMap: Record<string, string[]>
) {
  if (depth > MAX_DEPTH) return;
  if (visited.has(filePath)) return;

  // Basic Validation
  if (!fs.existsSync(filePath)) return;
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile()) return;

  visited.add(filePath);

  const content = fs.readFileSync(filePath, "utf-8");
  results.push({ path: filePath, content });

  // Regex to find imports: import ... from 'path' AND export ... from 'path'
  // Matches: import A from './A', import { A } from './A', export { A } from './A'
  const importRegex =
    /(?:import|export)\s+(?:(?:[\w*\s{},]*)\s+from\s+)?['"]([^'"]+)['"]/g;

  let match;
  while ((match = importRegex.exec(content)) !== null) {
    const importPathRaw = match[1];

    // Ignore libraries (react, next, zod) - heuristic: no starting . or / or alias
    // But we must check if it matches a tsconfig alias
    const isRelative = importPathRaw.startsWith(".");
    const isAlias = Object.keys(aliasMap).some((alias) =>
      importPathRaw.startsWith(alias.replace("/*", ""))
    );

    if (!isRelative && !isAlias) continue;

    const resolvedPath = resolveImportPath(
      filePath,
      importPathRaw,
      rootPath,
      aliasMap
    );

    if (resolvedPath && !visited.has(resolvedPath)) {
      // Avoid non-code assets
      const ext = path.extname(resolvedPath).toLowerCase();
      if (!EXCLUDED_EXTENSIONS.includes(ext)) {
        await traverse(
          resolvedPath,
          depth + 1,
          visited,
          results,
          rootPath,
          aliasMap
        );
      }
    }
  }
}

/**
 * Resolves a raw import string to a real file on disk
 */
function resolveImportPath(
  currentFilePath: string,
  importPath: string,
  rootPath: string,
  aliasMap: Record<string, string[]>
): string | null {
  let potentialPaths: string[] = [];

  // 1. Handle Aliases (e.g., "@/components/Button")
  let isAliasMatch = false;
  for (const [aliasPattern, targetPatterns] of Object.entries(aliasMap)) {
    // Remove strict wildcards for matching
    const cleanAlias = aliasPattern.replace("/*", "");

    if (importPath.startsWith(cleanAlias)) {
      isAliasMatch = true;
      const remainder = importPath.replace(cleanAlias, "");

      // Map to potential targets
      for (const target of targetPatterns) {
        const cleanTarget = target.replace("/*", "");
        const absoluteTarget = path.join(rootPath, cleanTarget, remainder);
        potentialPaths.push(absoluteTarget);
      }
      break; // Use first matching alias
    }
  }

  // 2. Handle Relative Paths
  if (!isAliasMatch) {
    potentialPaths.push(
      path.resolve(path.dirname(currentFilePath), importPath)
    );
  }

  // 3. Extension Resolution Strategy
  const extensions = [".tsx", ".ts", ".jsx", ".js", ".css", ".scss"];

  for (const basePath of potentialPaths) {
    // Case A: Exact file (unlikely for imports, but possible)
    if (fs.existsSync(basePath) && fs.lstatSync(basePath).isFile())
      return basePath;

    // Case B: Try appending extensions
    for (const ext of extensions) {
      const withExt = basePath + ext;
      if (fs.existsSync(withExt) && fs.lstatSync(withExt).isFile())
        return withExt;
    }

    // Case C: Index files (barrel files)
    const indexPath = path.join(basePath, "index");
    for (const ext of extensions) {
      const indexWithExt = indexPath + ext;
      if (fs.existsSync(indexWithExt) && fs.lstatSync(indexWithExt).isFile())
        return indexWithExt;
    }
  }

  return null;
}

/**
 * Parses tsconfig.json or jsconfig.json to get compilerOptions.paths
 */
function loadTsConfigPaths(rootPath: string): Record<string, string[]> {
  const configNames = ["tsconfig.json", "jsconfig.json"];

  for (const configName of configNames) {
    const configPath = path.join(rootPath, configName);
    if (fs.existsSync(configPath)) {
      try {
        const configFile = fs.readFileSync(configPath, "utf-8");
        // Use jsonc-parser because tsconfig often has comments, which breaks standard JSON.parse
        const parsed = jsonc.parse(configFile);
        return parsed?.compilerOptions?.paths || {};
      } catch (e) {
        console.error("Error parsing tsconfig", e);
      }
    }
  }
  return {};
}

/**
 * Formats the output to be AI-friendly
 */
function generateAIOutput(
  files: { path: string; content: string }[],
  rootPath: string
): string {
  let out =
    "I am providing a set of files that represent a component and its dependency tree.\n";
  out +=
    "Please focus on the first file as the entry point, but use the context from the others.\n\n";

  files.forEach((f) => {
    const relativePath = path.relative(rootPath, f.path);
    out += `<!-- FILE START: ${relativePath} -->\n`;
    out += "```" + path.extname(f.path).substring(1) + "\n";
    out += f.content;
    out += "\n```\n";
    out += `<!-- FILE END: ${relativePath} -->\n\n`;
  });

  return out;
}

export function deactivate() {}
