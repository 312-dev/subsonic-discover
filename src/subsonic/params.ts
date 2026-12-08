import { ErrorCode, SubsonicApiError } from './response.ts';

/** Request parameters from the query string and a form-encoded POST body, merged. */
export class Params {
  private readonly values: URLSearchParams;

  constructor(values: URLSearchParams) {
    this.values = values;
  }

  get(name: string): string | undefined {
    return this.values.get(name) ?? undefined;
  }

  getAll(name: string): string[] {
    return this.values.getAll(name).filter((value) => value !== '');
  }

  require(name: string): string {
    const value = this.values.get(name);
    if (value === null || value === '') {
      throw new SubsonicApiError(
        ErrorCode.MissingParameter,
        `Required parameter is missing: ${name}`,
      );
    }
    return value;
  }

  int(name: string, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
    const raw = this.values.get(name);
    if (raw === null || raw === '') {
      return fallback;
    }
    const value = Number.parseInt(raw, 10);
    if (!Number.isFinite(value)) {
      throw new SubsonicApiError(ErrorCode.Generic, `Parameter ${name} must be a number`);
    }
    return Math.min(max, Math.max(min, value));
  }

  optionalInt(name: string): number | undefined {
    const raw = this.values.get(name);
    if (raw === null || raw === '') {
      return undefined;
    }
    const value = Number.parseInt(raw, 10);
    return Number.isFinite(value) ? value : undefined;
  }

  bool(name: string, fallback: boolean): boolean {
    const raw = this.values.get(name);
    if (raw === null || raw === '') {
      return fallback;
    }
    return raw === 'true' || raw === '1';
  }
}
