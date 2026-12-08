/** A `next` value that stays inside the app, or null. */
export function safeNext(value: string | null): string | null {
  return value && value.startsWith('/') && !value.startsWith('//') && !value.startsWith('/\\') ? value : null;
}

/** Path to the other auth page that keeps the `next` destination. */
export function authPath(page: '/login' | '/signup', next: string | null): string {
  const target = safeNext(next);
  return target ? `${page}?next=${encodeURIComponent(target)}` : page;
}
