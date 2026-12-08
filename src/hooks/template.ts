/**
 * Hook body templates: JSON values whose strings may contain `{{placeholder}}`s.
 *
 * A string that is exactly one placeholder is replaced by the raw value, so
 * `"heard_at": "{{timestamp}}"` becomes a number and a missing ISRC becomes `null`. A
 * placeholder inside a longer string is replaced by its text, or by nothing when unset.
 * Unknown placeholders are left as written so a typo is visible in the delivered body.
 */

export type TemplateVars = Record<string, string | number | null | undefined>;

const PLACEHOLDER = /\{\{\s*([a-z_]+)\s*\}\}/g;
const WHOLE = /^\{\{\s*([a-z_]+)\s*\}\}$/;

export function renderTemplate(template: unknown, vars: TemplateVars): unknown {
  if (typeof template === 'string') {
    const whole = WHOLE.exec(template);
    if (whole?.[1] && whole[1] in vars) {
      return vars[whole[1]] ?? null;
    }
    return template.replace(PLACEHOLDER, (match, name: string) => {
      if (!(name in vars)) {
        return match;
      }
      const value = vars[name];
      return value == null ? '' : String(value);
    });
  }
  if (Array.isArray(template)) {
    return template.map((item) => renderTemplate(item, vars));
  }
  if (template && typeof template === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(template)) {
      out[key] = renderTemplate(value, vars);
    }
    return out;
  }
  return template;
}
