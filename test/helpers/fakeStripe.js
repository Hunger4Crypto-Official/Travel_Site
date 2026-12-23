// A small stand-in for Stripe behind fetchJson: it keeps customers, payment pages,
// and subscriptions, in the shapes documented for STRIPE_API_VERSION.
export function fakeStripe() {
  const stripe = { calls: [], sessions: [], subscriptions: [], declineChanges: false };
  let customers = 0;
  const list = (data) => ({ object: 'list', data });

  stripe.addSubscription = ({ price, userId, customer, status = 'active' }) => {
    const id = `sub_${stripe.subscriptions.length + 1}`;
    stripe.subscriptions.push({
      id, object: 'subscription', customer, status, metadata: userId ? { userId } : {}, pending_update: null,
      items: { data: [{ id: `si_${id}`, current_period_end: 1_900_000_000, price: { id: price } }] },
      latest_invoice: { id: `in_${id}`, hosted_invoice_url: `https://invoice.stripe.com/i/${id}` }
    });
    return id;
  };

  // The member completes the open payment page. Returns the subscription id.
  stripe.pay = ({ status } = {}) => {
    const session = stripe.sessions.find((candidate) => candidate.status === 'open');
    session.status = 'complete';
    const { form } = session;
    return stripe.addSubscription({ price: form['line_items[0][price]'], userId: form['subscription_data[metadata][userId]'], customer: form.customer, status });
  };

  stripe.fetchJson = async (address, { method, headers, body }) => {
    const url = new URL(address);
    const path = url.pathname.replace('/v1', '');
    const form = Object.fromEntries(new URLSearchParams(body));
    stripe.calls.push({ method, path, headers, form });
    const [, resource, id, action] = path.match(/^\/(customers|subscriptions|checkout\/sessions)(?:\/([^/]+))?(?:\/([^/]+))?$/);
    if (resource === 'customers') return { id: `cus_${customers += 1}` };
    if (resource === 'checkout/sessions') {
      if (method === 'GET') return list(stripe.sessions.filter((session) => session.status === url.searchParams.get('status') && session.form.customer === url.searchParams.get('customer')));
      if (action === 'expire') return Object.assign(stripe.sessions.find((session) => session.id === id), { status: 'expired' });
      const session = { id: `cs_${stripe.sessions.length + 1}`, status: 'open', form };
      session.url = `https://checkout.stripe.com/c/${session.id}`;
      stripe.sessions.push(session);
      return session;
    }
    if (!id) return list(stripe.subscriptions.filter((subscription) => subscription.customer === url.searchParams.get('customer') && subscription.status !== 'canceled'));
    const subscription = stripe.subscriptions.find((candidate) => candidate.id === id);
    if (method === 'DELETE') subscription.status = 'canceled';
    if (method === 'POST') {
      if (stripe.declineChanges) subscription.pending_update = { expires_at: 1 };
      else subscription.items.data[0].price.id = form['items[0][price]'];
    }
    return structuredClone(subscription);
  };
  return stripe;
}
