// Reads settings from .env (next to compose.yaml) and the process environment. The process environment wins.
import { existsSync } from "node:fs";
import { join } from "node:path";

export const ROOT = new URL("../..", import.meta.url).pathname;

export function loadDotEnv(): void {
  const file = join(ROOT, ".env");
  if (existsSync(file)) process.loadEnvFile(file);
}

/** A setting that must be there; stops with a clear message when it is missing. */
export function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`${name} is not set. Add it to .env (see .env.example).`);
  }
  return value.trim();
}

export function optional(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value.trim() === "" ? fallback : value.trim();
}

export function yes(value: string): boolean {
  return ["yes", "true", "1", "on"].includes(value.toLowerCase());
}
