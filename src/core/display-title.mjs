export function usableText(value) {
  if (typeof value !== 'string') return null;
  return value.trim() === '' ? null : value;
}

export function entryDisplayTitle(entry) {
  return usableText(entry?.title) ?? usableText(entry?.description) ?? usableText(entry?.id) ?? null;
}

export function storedDisplayTitle(stored, fallback) {
  return usableText(stored) ?? usableText(fallback) ?? null;
}
