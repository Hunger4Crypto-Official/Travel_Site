// The error for an API that answers a search with `status: false`. These APIs
// send a list when they complain about parameters and plain text for the rest,
// such as a used-up quota. A list therefore counts as a bad request, which says
// nothing about the health of the provider (see TravelEngine.searchProvider).
export function apiRejection(source, { message }) {
  const complaints = Array.isArray(message);
  const reason = complaints
    ? message.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join('; ')
    : message;
  const err = new Error(`${source} error: ${reason || 'request rejected'}`);
  if (complaints) err.statusCode = 400;
  return err;
}
