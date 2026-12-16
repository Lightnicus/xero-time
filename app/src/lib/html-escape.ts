/** Escapes text for HTML bodies and attribute values, such as in the app's emails. */
export const escapeHTML = (value: string): string =>
  value.replace(
    /[&<>"']/g,
    (character) =>
      ({ '"': '&quot;', '&': '&amp;', "'": '&#39;', '<': '&lt;', '>': '&gt;' })[character] ??
      character,
  )
