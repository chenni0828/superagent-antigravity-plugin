import path from "node:path";

/** Compare against the single invocation approved in the plan. Codex may display its shell wrapper. */
export function matchesValidationCommand(actual: string, expected: string): boolean {
  const approved = expected.trim();
  const observed = actual.trim();
  if (!approved || /[\r\n]/.test(observed)) return false;
  if (approved === observed) return true;
  const shell = /^(?:"([^"]+)"|'([^']+)'|(\S+))\s+(.+)$/.exec(observed);
  if (!shell) return false;
  const name = path.win32.basename(shell[1] ?? shell[2] ?? shell[3]!).toLowerCase();
  const args = shell[4]!;
  let body: string | undefined;
  if (/^(pwsh|powershell)(\.exe)?$/.test(name)) {
    body = /^(?:(?:-NoLogo|-NoProfile|-NonInteractive)\s+)*-Command\s+(.+)$/i.exec(args)?.[1];
  } else if (/^(?:sh|bash|zsh|dash)$/.test(name)) {
    body = /^-l?c\s+(.+)$/.exec(args)?.[1];
  } else if (name === "cmd.exe" || name === "cmd") {
    body = /^(?:\/[ds]\s+)*\/c\s+(.+)$/i.exec(args)?.[1];
  }
  if (!body) return false;
  return body === approved || body === '"' + approved + '"' || body === "'" + approved + "'";
}
