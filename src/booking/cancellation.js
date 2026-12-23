// Confirms a cancellation with a supplier and says honestly how it ended. After
// an error it asks the supplier once more, because a call that timed out, or one
// repeated after it had already worked, may well have cancelled the booking.
//
//   confirm() the call that cancels       lookup() reads the current state
//   done(answer) true when an answer says that the booking is cancelled
//
// Resolves to the answer that says so. Otherwise rejects, with `refused: true`
// when the supplier turned the request down and the booking is still active, and
// without it when the outcome is unknown.
export async function confirmCancellation({ confirm, lookup, done }) {
  let failure;
  try {
    const answer = await confirm();
    if (done(answer)) return answer;
  } catch (err) {
    failure = err;
  }
  let current = null;
  try {
    current = await lookup();
  } catch (err) {
    failure ??= err;
  }
  if (current && done(current)) return current;
  const refused = Boolean(current) && isRefusal(failure);
  throw Object.assign(new Error(refused
    ? 'The booking was not cancelled. It is still active.'
    : 'The booking could not be cancelled right now. Please try again.'), { statusCode: 502, refused, cause: failure });
}

// A 4xx answer to our request, other than "slow down" or "timed out".
function isRefusal(err) {
  return err?.statusCode >= 400 && err.statusCode < 500 && ![408, 429].includes(err.statusCode);
}
