/**
 * Which template CodeLens to show.
 *
 * `edit` is the jump lens on a call whose template exists.
 * `missing` is the warning lens on a call whose template does not.
 * `minimal` keeps the jump lens and only on calls outside a template body.
 */

export type CodeLensLevel = "all" | "minimal" | "off";
export type CodeLensKind = "edit" | "missing";

export interface CodeLensSettings {
  enabled: boolean;
  level: CodeLensLevel;
  edit: boolean;
  missing: boolean;
}

export const defaultCodeLensSettings: CodeLensSettings = {
  enabled: true,
  level: "all",
  edit: true,
  missing: true,
};

export function parseCodeLensLevel(value: unknown): CodeLensLevel {
  return value === "minimal" || value === "off" || value === "all" ? value : "all";
}

export function parseCodeLensSettings(raw: {
  enabled?: unknown;
  level?: unknown;
  edit?: unknown;
  missing?: unknown;
}): CodeLensSettings {
  return {
    enabled: raw.enabled !== false,
    level: parseCodeLensLevel(raw.level),
    edit: raw.edit !== false,
    missing: raw.missing !== false,
  };
}

/** A lens of this kind, at a call that is or is not inside a template body. */
export function showCodeLens(kind: CodeLensKind, insideTemplate: boolean, settings: CodeLensSettings): boolean {
  if (!settings.enabled || settings.level === "off") return false;
  if (settings.level === "minimal") return kind === "edit" && settings.edit && !insideTemplate;
  return kind === "edit" ? settings.edit : settings.missing;
}
