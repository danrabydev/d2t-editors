export type CompileOn = "change" | "save" | "off";

/** Why a compile is being asked for. */
export type Trigger = "type" | "save" | "disk" | "startup" | "dependent" | "settings" | "manual";

export interface Policy {
  compileOn: CompileOn;
  watch: boolean;
}

/** `open` is true when the file is open in an editor. */
export function shouldCompile(trigger: Trigger, policy: Policy, open: boolean): boolean {
  if (trigger === "manual") return true;
  if (policy.compileOn === "off") return false;
  switch (trigger) {
    case "type":
      return policy.compileOn === "change";
    case "save":
      return true;
    case "disk":
      return policy.watch;
    default:
      return policy.watch || open;
  }
}

export function parseCompileOn(value: unknown): CompileOn {
  return value === "save" || value === "change" ? value : "off";
}

export function isD2tFile(file: string): boolean {
  return /\.d2t$/i.test(file);
}

export function siblingName(file: string): string {
  const base = file.split(/[\\/]/).pop() as string;
  return base.replace(/\.d2t$/i, "") + ".d2";
}
