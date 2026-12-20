/** Optional operator-provided exports. Never bundle private profile files. */
type ProfilePack = Record<string, unknown>;
declare global {
  interface Window { TRACEDECAY_PROFILE_PACK?: ProfilePack }
}

function profileValue(path: string): unknown {
  return typeof window === "undefined" ? undefined : window.TRACEDECAY_PROFILE_PACK?.[path];
}

export function profileRows<T>(path: string): T[] | null {
  const value = profileValue(path);
  if (value === undefined) return null;
  if (!Array.isArray(value)) throw new TypeError(`Profile export must be an array: ${path}`);
  return value as T[];
}

export function profileObject<T extends object>(path: string): T | null {
  const value = profileValue(path);
  if (value === undefined) return null;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`Profile export must be an object: ${path}`);
  }
  return value as T;
}
