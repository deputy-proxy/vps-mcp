export function runtimeResponseError(message, operation) {
  if (!message?.error) return null;
  const detail = typeof message.error === 'string'
    ? message.error
    : typeof message.error.message === 'string'
      ? message.error.message
      : null;
  return new Error(detail ?? `${operation} failed`);
}
