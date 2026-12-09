/**
 * Finds templates by name: a folder under `<data dir>/templates/<name>` wins over the built-in
 * `templates/<name>`, and a value containing a slash is a folder path. Loaded templates are
 * kept until a file in the folder changes, so an edited template is picked up without a
 * restart.
 *
 * A template that fails to load is logged once (naming the file and key) and replaced by the
 * built-in default; if that fails too, the caller draws a plain mosaic.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import { logger } from '../log.ts';
import { builtinTemplatesDir, loadTemplate, TemplateError, type Template } from './template.ts';

const log = logger('covers');

export const DEFAULT_TEMPLATE = 'duotone';
/** The name that turns templates off: playlists get a plain 2x2 mosaic. */
export const NO_TEMPLATE = 'none';

interface Entry {
  signature: string;
  template: Template | null;
  error: TemplateError | null;
}

function signature(dir: string): string {
  try {
    return readdirSync(dir, { recursive: true })
      .map((name) => {
        const stat = statSync(path.join(dir, String(name)), { throwIfNoEntry: false });
        return stat ? `${String(name)}:${stat.size}:${stat.mtimeMs}` : '';
      })
      .sort()
      .join('|');
  } catch {
    return 'missing';
  }
}

export class TemplateStore {
  private readonly loaded = new Map<string, Entry>();

  /** `<data dir>/templates`, or null for built-ins only. */
  private readonly userDir: string | null;

  constructor(userDir: string | null) {
    this.userDir = userDir;
  }

  /** The folder a template name refers to, or null when there is none. */
  locate(name: string): string | null {
    if (name.includes('/') || name.includes(path.sep)) {
      return path.resolve(name);
    }
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) {
      return null;
    }
    if (this.userDir) {
      const user = path.join(this.userDir, name);
      if (existsSync(path.join(user, 'template.json'))) {
        return user;
      }
    }
    const builtin = path.join(builtinTemplatesDir(), name);
    return existsSync(path.join(builtin, 'template.json')) ? builtin : null;
  }

  /** Loads the template in `dir`; throws `TemplateError`. */
  load(dir: string): Template {
    const current = signature(dir);
    const cached = this.loaded.get(dir);
    if (cached && cached.signature === current) {
      if (cached.template) {
        return cached.template;
      }
      throw cached.error ?? new TemplateError(path.basename(dir), '', 'failed to load');
    }
    try {
      const template = loadTemplate(dir);
      this.loaded.set(dir, { signature: current, template, error: null });
      return template;
    } catch (error) {
      const failure =
        error instanceof TemplateError
          ? error
          : new TemplateError(
              path.basename(dir),
              '',
              error instanceof Error ? error.message : String(error),
            );
      this.loaded.set(dir, { signature: current, template: null, error: failure });
      throw failure;
    }
  }

  /**
   * The template to use for `name`, falling back to the built-in default; null means a plain
   * mosaic (`none`, or nothing loads at all).
   */
  resolve(name: string): Template | null {
    if (name === NO_TEMPLATE) {
      return null;
    }
    const dir = this.locate(name);
    if (dir) {
      try {
        return this.load(dir);
      } catch (error) {
        this.report(dir, error);
      }
    } else {
      this.report(name, new TemplateError(name, '', 'no template with this name was found'));
    }
    if (name === DEFAULT_TEMPLATE && dir === path.join(builtinTemplatesDir(), DEFAULT_TEMPLATE)) {
      return null;
    }
    const fallback = path.join(builtinTemplatesDir(), DEFAULT_TEMPLATE);
    try {
      return this.load(fallback);
    } catch (error) {
      this.report(fallback, error);
      return null;
    }
  }

  private readonly reported = new Set<string>();

  /** Logs a template problem once per folder state, so a broken template does not flood logs. */
  private report(where: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    const key = `${where}\n${message}`;
    if (this.reported.has(key)) {
      return;
    }
    this.reported.add(key);
    log.error(
      `cover template problem, using the built-in "${DEFAULT_TEMPLATE}" instead: ${message}`,
    );
  }
}
