// Google names a comment or suggestion author by display name only.

/** A Google display name to a person. A name two people share says who neither is, so it goes to the fallback, not to whoever was listed last. */
export function personIn(names: Record<string, string>, fallback: number) {
  const byName = new Map<string, string | null>();
  for (const [id, name] of Object.entries(names)) {
    const key = name.toLowerCase();
    byName.set(key, byName.has(key) ? null : id);
  }
  return (name: string | undefined) =>
    Number(byName.get((name ?? "").trim().toLowerCase()) ?? fallback);
}
